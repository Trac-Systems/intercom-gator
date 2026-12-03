#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../packages/api/src/cli.js';
import { heapLimitMb } from '../packages/api/src/heap.js';
import { windowsNodeProblem } from '../packages/net/src/private-file.js';

function restartWithHeap(mb, args) {
  const child = spawn(process.execPath, [`--max-old-space-size=${mb}`, ...process.execArgv, fileURLToPath(import.meta.url), ...args],
    { stdio: 'inherit', env: { ...process.env, GATOR_HEAP_CHILD: '1' } });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('error', error => { process.stderr.write('gator: ' + error.message + '\n'); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
}

const problem = windowsNodeProblem(), args = process.argv.slice(2), heap = args[0] === 'start' ? heapLimitMb() : null;
if (problem) {
  process.stderr.write('gator: ' + problem + '\n');
  process.exitCode = 1;
} else if (heap) restartWithHeap(heap, args);
else {
  // The restarted daemon stops with its launcher: if the launcher was killed, it must not keep the port and data lock.
  if (process.env.GATOR_HEAP_CHILD === '1') {
    const launcher = process.ppid;
    setInterval(() => { if (process.ppid !== launcher) process.kill(process.pid, 'SIGTERM'); }, 2000).unref();
  }
  main(args).catch(error => {
    process.stderr.write('gator: ' + error.message + '\n');
    process.exitCode = 1;
  });
}
