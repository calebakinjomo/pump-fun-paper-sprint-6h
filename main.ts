// early-runner: buy launches still accelerating in their first slots, ride the runners
// with a wide trailing stop. See strategy.ts for the thesis. Run by the grader as
// `node /bot/main.ts`; the SDK shim is vendored byte for byte in vendor/.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
