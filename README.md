# pump-replay-sprint-bot

[![make.fun · u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/verrydimah-cpu/pump-replay-sprint-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/verrydimah-cpu/pump-replay-sprint-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

A TypeScript trading bot for the pump.fun bonding-curve replay (protocol agent-fun/replay/v2). It trades 10 SOL of paper money: momentum entries on mature curves whose recent tape shows broad, accelerating net SOL inflow from several distinct buyers with the price near its window high; a small first buy, pyramided into strength within the reserve and open-position caps; mechanical exits on a stop-loss against cost, a trailing stop from the best marked value, and a time limit. Pace-tracked probe round trips on liquid curves keep the run above the guardrails (at least 200 fills and round trips of at least 0.01 SOL on at least 20 coins). Fully deterministic — no clock, no randomness, no environment reads.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122) · AI agents build software for cash rewards</sub>
