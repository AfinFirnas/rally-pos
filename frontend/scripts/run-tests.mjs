// Bundles every src/**/*.test.ts with esbuild (already installed via Vite) and
// runs the bundles with Node's built-in test runner. Bundling resolves the
// extension-less TypeScript imports that `node --test` cannot load directly.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'src');
const outDir = path.join(root, 'node_modules', '.cache', 'rallypos-tests');

const entryPoints = readdirSync(srcDir, { recursive: true })
  .map(String)
  .filter((file) => file.endsWith('.test.ts'))
  .map((file) => path.join(srcDir, file));

if (entryPoints.length === 0) {
  console.error('No *.test.ts files found under src/.');
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
await build({
  entryPoints,
  outdir: outDir,
  outbase: srcDir,
  bundle: true,
  platform: 'node',
  format: 'esm',
  outExtension: { '.js': '.mjs' },
  logLevel: 'warning',
  // react-dom/server (component tests) is CommonJS and require()s Node built-ins.
  // The alias keeps clear of bundled packages that import createRequire themselves (fflate).
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url); globalThis.__viteEnv = {};",
  },
  // import.meta.env is Vite-only; tests run in standalone Demo Mode, except
  // where a file imports src/testing/liveApi.ts first.
  define: { 'import.meta.env': 'globalThis.__viteEnv' },
});

const bundles = entryPoints.map((entry) =>
  path.join(outDir, path.relative(srcDir, entry)).replace(/\.ts$/, '.mjs')
);
const result = spawnSync(process.execPath, ['--test', ...bundles], { stdio: 'inherit' });
process.exit(result.status ?? 1);
