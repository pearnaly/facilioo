#!/usr/bin/env node
import { start } from './start.js';

// See start(): the guards go in first, then the rest of the program is loaded and run.
await start(process, async () => ({
  ...(await import('./deps.js')),
  ...(await import('./main.js')),
}));
