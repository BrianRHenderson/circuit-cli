#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const args = process.argv.slice(2);
const command = args.shift() ?? 'test';
if (command === 'test') {
  const require = createRequire(import.meta.url);
  const vitest = require.resolve('vitest/vitest.mjs');
  const watch = args.includes('--watch');
  const child = spawn(process.execPath, [vitest, ...(watch ? [] : ['run']), ...args], { stdio: 'inherit', cwd: process.cwd(), env: process.env });
  child.on('error', error => { console.error(`Circuit could not start Vitest: ${error.message}`); process.exitCode = 2; });
  child.on('exit', (code, signal) => { process.exitCode = signal ? 2 : (code ?? 2); });
} else {
  console.error(`Unknown command: ${command}\nUsage: circuit test [Vitest options]`);
  process.exitCode = 2;
}
