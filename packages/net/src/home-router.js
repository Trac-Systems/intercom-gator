/** Keep the original constructor options when the local setting is off. */
export function homeRouterOptions(options, homeRouter) {
  if (!homeRouter) return options;
  return {
    ...options,
    maxPeers: Math.min(options.maxPeers ?? 64, 32),
    maxParallel: Math.min(options.maxParallel ?? 3, 3),
    randomPunchInterval: Infinity,
    deferRandomPunch: true,
  };
}
