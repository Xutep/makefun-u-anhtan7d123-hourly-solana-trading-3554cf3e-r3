import * as readline from "node:readline";

type Side = "buy" | "sell";

interface SymbolInfo {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

interface HelloMessage {
  type: "hello";
  symbols: SymbolInfo[];
  capital?: { quote_scale?: number; quote_units?: string };
  caps?: {
    max_open_positions?: number;
    max_orders_per_bar?: number;
    max_weight_bps?: number;
  };
  fees?: {
    fee_bps?: number;
    slippage_bps?: number;
    min_notional_quote_units?: string;
  };
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  o?: unknown;
  h?: unknown;
  l?: unknown;
  c?: unknown;
  v?: unknown;
  o_depth?: unknown;
  c_depth?: unknown;
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface BatchMessage {
  type: "batch";
  seq: number;
  t?: unknown;
  bars: Bar[];
  fills?: unknown[];
  account: Account;
}

interface Order {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

interface History {
  closes: bigint[];
  returns: number[];
  lastClose?: bigint;
  peakValue: number;
  lastExitSeq: number;
}

interface Signal {
  symbol: string;
  score: number;
  slow: number;
  close: bigint;
  aboveSma: boolean;
  eligible: boolean;
  fresh: boolean;
  cDepth?: bigint;
}

const histories = new Map<string, History>();
let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let minNotional = 1_000_000n;
let maxOpenPositions = 10;
let maxOrdersPerBar = 16;
let maxWeightBps = 2500;
let warmupBars = 0;
let ordersSent = 0;
let nextRebalanceSeq: number | undefined;
let pendingBuys = false;

const MAX_SLIPPAGE_BPS = 140; // Allow a little more room for hourly gaps on rotation orders.
const POSITION_CAP = 0.24; // Stay safely under the 25% weight cap after price drift between batches.
const MIN_TRADE_EQUITY_FRACTION = 0.02;

function safeInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function parseBig(value: unknown, fallback = 0n): bigint {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  try {
    const s = String(value);
    if (!/^-?\d+$/.test(s)) return fallback;
    return BigInt(s);
  } catch {
    return fallback;
  }
}

function pow10(scale: number): bigint {
  return 10n ** BigInt(Math.max(0, Math.min(18, Math.floor(scale))));
}

function numberOfUnits(value: bigint): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

function positionValue(qty: bigint, close: bigint, info: SymbolInfo): bigint {
  if (qty <= 0n || close <= 0n) return 0n;
  const denominator = pow10(info.qty_scale + info.price_scale);
  return (qty * close * pow10(quoteScale)) / denominator;
}

function validatedClose(bar: Bar): bigint | undefined {
  const close = parseBig(bar.c, -1n);
  if (close <= 0n) return undefined;

  const hasOhl = bar.o !== undefined && bar.h !== undefined && bar.l !== undefined;
  if (hasOhl) {
    const open = parseBig(bar.o, -1n);
    const high = parseBig(bar.h, -1n);
    const low = parseBig(bar.l, -1n);
    if (open <= 0n || high <= 0n || low <= 0n) return undefined;
    if (high < (open > close ? open : close)) return undefined;
    if (low > (open < close ? open : close)) return undefined;
  } else {
    for (const value of [bar.o, bar.h, bar.l]) {
      if (value !== undefined && parseBig(value, -1n) <= 0n) return undefined;
    }
  }
  return close;
}

function addBar(bar: Bar): boolean {
  const h = histories.get(bar.symbol);
  if (!h) return false;
  const close = validatedClose(bar);
  if (close === undefined) return false;

  if (h.lastClose !== undefined && h.lastClose > 0n) {
    const oldN = Number(h.lastClose);
    const newN = Number(close);
    if (oldN > 0 && newN > 0 && Number.isFinite(oldN) && Number.isFinite(newN)) {
      const r = Math.log(newN / oldN);
      if (Number.isFinite(r)) h.returns.push(r);
    }
  }
  h.closes.push(close);
  if (h.closes.length > 200) h.closes.shift();
  if (h.returns.length > 199) h.returns.shift();
  h.lastClose = close;
  return true;
}

function meanTail(values: bigint[], count: number): number {
  const tail = values.slice(Math.max(0, values.length - count));
  if (tail.length === 0) return 0;
  let sum = 0;
  for (const x of tail) sum += Number(x);
  return sum / tail.length;
}

function stdevTail(values: number[], count: number): number {
  const tail = values.slice(Math.max(0, values.length - count));
  if (tail.length < 2) return 0;
  let mean = 0;
  for (const x of tail) mean += x;
  mean /= tail.length;
  let variance = 0;
  for (const x of tail) variance += (x - mean) * (x - mean);
  return Math.sqrt(variance / tail.length);
}

function scaledReturn(closes: bigint[], lookback: number): number {
  const span = Math.min(lookback, closes.length - 1);
  if (span <= 0) return 0;
  const from = Number(closes[closes.length - 1 - span]);
  const to = Number(closes[closes.length - 1]);
  if (!(from > 0) || !(to > 0) || !Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return (to / from - 1) * (24 / span);
}

function depthMinimum(value: unknown): bigint | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  let minimum: bigint | undefined;
  for (const entry of value) {
    const x = parseBig(entry, -1n);
    if (x <= 0n) return undefined;
    if (minimum === undefined || x < minimum) minimum = x;
  }
  return minimum;
}

function makeSignals(batchBars: Bar[]): Map<string, Signal> {
  const fresh = new Set<string>();
  const depth = new Map<string, bigint | undefined>();
  for (const bar of batchBars) {
    if (addBar(bar)) fresh.add(bar.symbol);
    depth.set(bar.symbol, depthMinimum(bar.c_depth));
  }

  const signals = new Map<string, Signal>();
  for (const info of symbols) {
    const h = histories.get(info.symbol)!;
    const n = h.closes.length;
    if (n === 0) continue;

    const close = h.closes[n - 1];
    const sma = meanTail(h.closes, Math.min(24, n));
    const closeN = Number(close);
    const aboveSma = closeN > 0 && closeN > sma;
    const fast = scaledReturn(h.closes, 12);
    const slow = scaledReturn(h.closes, 24);
    const vol = stdevTail(h.returns, 24);
    // The requested 0.50*slow + 0.20*slow terms combine to 0.70*slow.
    const score = 0.70 * slow + 0.30 * fast - 1.5 * vol * Math.sqrt(24);
    const eligible = n >= 13 && aboveSma && slow > -0.02;
    signals.set(info.symbol, {
      symbol: info.symbol,
      score,
      slow,
      close,
      aboveSma,
      eligible,
      fresh: fresh.has(info.symbol),
      cDepth: depth.get(info.symbol),
    });
  }
  return signals;
}

function makeOrderId(seq: number, symbol: string, side: Side): string {
  return `o${seq}-${symbol}-${side}`.slice(0, 64);
}

function quoteOrder(seq: number, symbol: string, notional: bigint): Order {
  return {
    side: "buy",
    client_id: makeOrderId(seq, symbol, "buy"),
    symbol,
    notional_quote_units: notional.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(seq: number, symbol: string, qty: bigint): Order {
  return {
    side: "sell",
    client_id: makeOrderId(seq, symbol, "sell"),
    symbol,
    qty: qty.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function onHello(msg: HelloMessage): void {
  symbols = Array.isArray(msg.symbols) ? msg.symbols : [];
  quoteScale = safeInt(msg.capital?.quote_scale, 6);
  minNotional = parseBig(msg.fees?.min_notional_quote_units, 1_000_000n);
  maxOpenPositions = safeInt(msg.caps?.max_open_positions, 10) || 10;
  maxOrdersPerBar = safeInt(msg.caps?.max_orders_per_bar, 16) || 16;
  maxWeightBps = safeInt(msg.caps?.max_weight_bps, 2500) || 2500;
  warmupBars = safeInt(msg.warmup_bars, 0);
  histories.clear();
  for (const s of symbols) {
    histories.set(s.symbol, {
      closes: [],
      returns: [],
      peakValue: 0,
      lastExitSeq: -1000,
    });
  }
  ordersSent = 0;
  nextRebalanceSeq = undefined;
  pendingBuys = false;
}

// Breadth tiers: risk-off 25%, neutral 55%, risk-on 90%, or 50% when unmeasurable.
function exposureForBreadth(measurableCount: number, breadth: number): number {
  if (measurableCount < 3) return 0.50;
  if (breadth < 0.35) return 0.25;
  if (breadth < 0.55) return 0.55;
  return 0.90;
}

// Protective loss and trailing stops apply every batch; ranking exits follow their caller's cadence.
function shouldExitPosition(args: {
  valueN: number;
  costN: number;
  peakValue: number;
  rankingExit: boolean;
}): boolean {
  return (args.costN > 0 && args.valueN < 0.955 * args.costN) ||
    (args.peakValue > args.costN && args.valueN < 0.94 * args.peakValue) ||
    args.rankingExit;
}

function onBatch(msg: BatchMessage): { type: "reply"; seq: number; orders: Order[] } {
  const seq = safeInt(msg.seq, 0);
  const bars = Array.isArray(msg.bars) ? msg.bars : [];
  const signals = makeSignals(bars);

  // Record bar history during warmup, but do not construct or mutate orders.
  if (seq < warmupBars) return { type: "reply", seq, orders: [] };

  const account = msg.account;
  const positions = Array.isArray(account?.positions) ? account.positions : [];
  const cash = parseBig(account?.cash_quote_units);
  const equity = parseBig(account?.equity_quote_units);
  const equityN = Math.max(0, numberOfUnits(equity));
  let remainingCash = cash;

  const currentBySymbol = new Map<string, { qty: bigint; cost: bigint; value: bigint }>();
  for (const p of positions) {
    const info = symbols.find((s) => s.symbol === p.symbol);
    const signal = signals.get(p.symbol);
    const qty = parseBig(p.qty);
    const cost = parseBig(p.cost_quote_units);
    const value = info && signal ? positionValue(qty, signal.close, info) : 0n;
    currentBySymbol.set(p.symbol, { qty, cost, value });

    const h = histories.get(p.symbol);
    if (h && value > 0n) h.peakValue = Math.max(h.peakValue, numberOfUnits(value));
    else if (h && qty <= 0n) h.peakValue = 0;
  }

  const ranked = [...signals.values()]
    .filter((s) => s.eligible)
    .sort((a, b) => b.score - a.score ||
      symbols.findIndex((x) => x.symbol === a.symbol) -
      symbols.findIndex((x) => x.symbol === b.symbol));

  const measurable = [...signals.values()]
    .filter((s) => histories.get(s.symbol)!.closes.length >= 13);
  const breadth = measurable.length
    ? measurable.filter((s) => s.aboveSma).length / measurable.length
    : 0;
  let exposure = exposureForBreadth(measurable.length, breadth);
  exposure = Math.min(exposure, (maxWeightBps / 10000) * Math.min(4, maxOpenPositions));

  const targetList = ranked.slice(0, Math.min(4, maxOpenPositions));
  const targetWeight = targetList.length > 0 ? exposure / targetList.length : 0;
  const targetValue = BigInt(Math.floor(equityN * targetWeight));
  const targetSet = new Set(targetList.map((s) => s.symbol));
  const topSix = new Set(ranked.slice(0, 6).map((s) => s.symbol));
  const lowestTier = measurable.length >= 3 && breadth < 0.35;

  const orders: Order[] = [];
  const sold = new Set<string>();
  const sellValueBySymbol = new Map<string, bigint>();

  // Stops and rank exits are evaluated on every non-warmup batch.
  for (const [symbol, p] of currentBySymbol) {
    const signal = signals.get(symbol);
    const info = symbols.find((s) => s.symbol === symbol);
    const h = histories.get(symbol);
    if (!signal || !info || !h || p.qty <= 0n || p.value <= 0n) continue;

    const valueN = numberOfUnits(p.value);
    const costN = numberOfUnits(p.cost);
    // Check rank exits every third batch to reduce churn and fee drag (86 trades, 171.36 USDC fees).
    const rankingExit = seq % 3 === 0 && (!signal.eligible || !topSix.has(symbol) ||
      (lowestTier && !targetSet.has(symbol)));
    if (!shouldExitPosition({ valueN, costN, peakValue: h.peakValue, rankingExit }) || seq - h.lastExitSeq < 3) continue;
    if (orders.length >= maxOrdersPerBar) break;

    orders.push(sellOrder(seq, symbol, p.qty));
    sold.add(symbol);
    sellValueBySymbol.set(symbol, p.value);
    h.lastExitSeq = seq;
  }

  const cadenceDue = nextRebalanceSeq === undefined || seq >= nextRebalanceSeq;
  // Start min-trades insurance a little earlier so a quiet tape still reaches 8 trades.
  const isProbeBatch = seq >= 40 && ordersSent < 8 && seq % 4 === 0;
  const doAllocation = cadenceDue || pendingBuys || isProbeBatch;
  const hasMeasurable = measurable.length > 0;

  // Plan trims before buys. Any sell defers all buys to the next batch.
  if (doAllocation && hasMeasurable && orders.length < maxOrdersPerBar) {
    for (const signal of targetList) {
      if (orders.length >= maxOrdersPerBar) break;
      const p = currentBySymbol.get(signal.symbol);
      const info = symbols.find((s) => s.symbol === signal.symbol);
      if (!p || !info || p.qty <= 0n || sold.has(signal.symbol) || p.value <= 0n) continue;

      const excess = p.value - targetValue;
      // Harvest an overweight holding once it exceeds target by 4% of equity.
      const trimThreshold = BigInt(Math.floor(equityN * 0.04));
      if (excess <= trimThreshold) continue;

      const trimQty = (p.qty * excess) / p.value;
      if (trimQty <= 0n) continue;
      const trimValue = positionValue(trimQty, signal.close, info);
      if (trimValue < minNotional) continue;

      orders.push(sellOrder(seq, signal.symbol, trimQty));
      sold.add(signal.symbol);
      sellValueBySymbol.set(signal.symbol, trimValue);
    }
  }

  if (sold.size > 0) {
    pendingBuys = true;
    nextRebalanceSeq = seq + 1;
    for (const order of orders) ordersSent++;
    return {
      type: "reply",
      seq,
      orders: orders.slice(0, Math.min(16, maxOrdersPerBar)),
    };
  }

  if (!doAllocation || orders.length >= maxOrdersPerBar) {
    for (const order of orders) ordersSent++;
    return { type: "reply", seq, orders: orders.slice(0, Math.min(16, maxOrdersPerBar)) };
  }

  pendingBuys = false;
  if (hasMeasurable) nextRebalanceSeq = seq + 6;

  const minTrade = BigInt(Math.floor(equityN * MIN_TRADE_EQUITY_FRACTION));
  const heldCount = positions.filter((p) => parseBig(p.qty) > 0n).length;
  const buyCandidates = targetList.filter((s) => s.fresh && s.cDepth !== undefined);

  const appendBuy = (signal: Signal, desired: bigint, firstEntry: boolean): void => {
    if (orders.length >= maxOrdersPerBar || signal.cDepth === undefined) return;
    const info = symbols.find((s) => s.symbol === signal.symbol);
    if (!info) return;
    const p = currentBySymbol.get(signal.symbol) ?? { qty: 0n, cost: 0n, value: 0n };
    const valueN = numberOfUnits(p.value);
    const weightRoom = BigInt(Math.floor(Math.max(0, equityN * POSITION_CAP - valueN)));
    let notional = desired;
    const cashRoom = remainingCash > 0n ? (remainingCash * 995n) / 1000n : 0n;
    if (notional > cashRoom) notional = cashRoom;
    if (notional > weightRoom) notional = weightRoom;
    // Deeper observed pools permit a modestly larger 3% slice while retaining an impact cap.
    const depthCap = (signal.cDepth * 3n) / 100n;
    if (notional > depthCap) notional = depthCap;

    if (notional < minNotional) return;
    if (!firstEntry && notional < minTrade) return;
    if (!firstEntry && desired <= BigInt(Math.floor(Math.max(5_000_000, equityN * 0.01)))) return;

    orders.push(quoteOrder(seq, signal.symbol, notional));
    remainingCash -= notional;
  };

  if (hasMeasurable) {
    for (const signal of buyCandidates) {
      if (orders.length >= maxOrdersPerBar) break;
      const p = currentBySymbol.get(signal.symbol) ?? { qty: 0n, cost: 0n, value: 0n };
      if (p.qty <= 0n && heldCount >= maxOpenPositions) continue;
      const difference = targetValue - p.value;
      if (difference <= 0n) continue;
      appendBuy(signal, difference, p.qty <= 0n);
    }
  }

  // Probe insurance uses only eligible candidates first, then the best fresh
  // measurable symbol by slow return; if none exist, use a fresh history symbol.
  if (isProbeBatch && orders.length < maxOrdersPerBar) {
    let probe = ranked.find((s) => s.fresh && s.cDepth !== undefined &&
      (currentBySymbol.get(s.symbol)?.qty ?? 0n) <= 0n);
    if (!probe) {
      probe = ranked.find((s) => s.fresh && s.cDepth !== undefined &&
        (currentBySymbol.get(s.symbol)?.qty ?? 0n) > 0n);
    }
    if (!probe) {
      probe = [...signals.values()]
        .filter((s) => s.fresh && s.cDepth !== undefined &&
          histories.get(s.symbol)!.closes.length >= 13)
        .sort((a, b) => b.slow - a.slow ||
          symbols.findIndex((x) => x.symbol === a.symbol) -
          symbols.findIndex((x) => x.symbol === b.symbol))[0];
    }
    if (!probe) {
      probe = [...signals.values()]
        .filter((s) => s.fresh && s.cDepth !== undefined)
        .sort((a, b) => Number(b.close - a.close))[0];
    }

    if (probe && !orders.some((o) => o.symbol === probe!.symbol)) {
      const p = currentBySymbol.get(probe.symbol) ?? { qty: 0n, cost: 0n, value: 0n };
      const desired = BigInt(Math.floor(equityN * 0.06));
      appendBuy(probe, desired, p.qty <= 0n);
    }
  }

  const cappedOrders = orders.slice(0, Math.min(16, maxOrdersPerBar));
  for (const order of cappedOrders) ordersSent++;
  return { type: "reply", seq, orders: cappedOrders };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line: string) => {
  if (!line.trim()) return;
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;

  const type = (message as { type?: unknown }).type;
  if (type === "hello") {
    onHello(message as HelloMessage);
  } else if (type === "batch") {
    const reply = onBatch(message as BatchMessage);
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
});
