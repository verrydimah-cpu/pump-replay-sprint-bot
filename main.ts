// pump-replay-sprint-bot: entrypoint for the Pump.fun Replay Sprint.
//
// The grader runs `node main.ts`. The wire protocol (hello, batch, orders)
// is owned by the vendored SDK shim in vendor/makefun-bot.ts; all trading
// decisions live in strategy.ts. This file only wires the two together.

import { runBot } from './vendor/makefun-bot.ts';
import { buildBot, TUNING } from './strategy.ts';

await runBot(buildBot(TUNING));
