import { totalmem } from 'node:os';
import { getHeapStatistics } from 'node:v8';

// Node's default heap limit (~4 GB) is tight for a large node (owner node 12-03: 2.6-3.3 GB in use, 16% of the main
// thread in GC). On a machine with plenty of RAM the daemon restarts itself once with a larger limit, unless the user
// already chose one (--max-old-space-size or NODE_OPTIONS) or GATOR_HEAP_MB=0.
export function heapLimitMb({ ram = totalmem(), env = process.env, execArgv = process.execArgv, current = getHeapStatistics().heap_size_limit } = {}) {
  if (env.GATOR_HEAP_CHILD === '1' || [...execArgv, env.NODE_OPTIONS ?? ''].some(a => /max-old-space-size/.test(a))) return null;
  const GB = 2 ** 30, wanted = env.GATOR_HEAP_MB !== undefined ? Number(env.GATOR_HEAP_MB)
    : ram >= 64 * GB ? 12_288 : ram >= 32 * GB ? 8_192 : 0;
  return Number.isSafeInteger(wanted) && wanted > 0 && wanted * 2 ** 20 > current ? wanted : null;
}
