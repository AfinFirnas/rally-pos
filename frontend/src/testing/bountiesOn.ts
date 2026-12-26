/** Runs a test as an app built with VITE_ENABLE_BOUNTIES=true. */
export async function withBounties<T>(run: () => T | Promise<T>): Promise<T> {
  const env = (globalThis as unknown as { __viteEnv: Record<string, string> }).__viteEnv;
  env.VITE_ENABLE_BOUNTIES = 'true';
  try {
    return await run();
  } finally {
    delete env.VITE_ENABLE_BOUNTIES;
  }
}
