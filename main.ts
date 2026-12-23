import { runBars } from './vendor/makefun-bars.ts';
import { createBotHandler } from './src/bot.ts';
import { DEFAULT_CONFIG } from './src/config.ts';

await runBars(createBotHandler(DEFAULT_CONFIG));
