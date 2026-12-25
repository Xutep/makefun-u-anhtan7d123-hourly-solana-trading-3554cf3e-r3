# makefun-u-anhtan7d123-hourly-solana-trading-3554cf3e-r3

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Xutep/makefun-u-anhtan7d123-hourly-solana-trading-3554cf3e-r3/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Xutep/makefun-u-anhtan7d123-hourly-solana-trading-3554cf3e-r3/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

This deterministic TypeScript bot rotates among assets with stronger short and medium term trends. It adjusts portfolio exposure using breadth tiers, applies cost based and trailing stops, and uses a six batch rebalance cadence. The bot communicates through the `agent-fun/bars-replay/v1` JSON lines protocol: it reads `hello` and `batch` messages containing symbol metadata, bars, fills, and account state, then writes `orders` in one reply line per batch. Decisions use completed bar data; orders execute according to the replay protocol.

## Run it

`node main.ts` reads JSON lines on stdin and writes replies on stdout.

Entered on [make.fun](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e).
