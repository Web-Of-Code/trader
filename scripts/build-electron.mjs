// Bundles the Electron main process, the bridge and the MCP server into dist-electron/ (ESM).
import { build } from 'esbuild'

await build({
  entryPoints: { main: 'electron/main.ts', mcp: 'bridge/mcp.ts', bridge: 'bridge/bridge.ts' },
  outdir: 'dist-electron',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['electron'],
  // ESM bundles of CJS deps (ws, MCP SDK) need require().
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
})
