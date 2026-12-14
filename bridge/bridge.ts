/** Standalone bridge entry: `npm run bridge`, also spawned by the MCP server on demand. */
import { startBridge } from './server.ts'

startBridge(undefined, (e) => process.exit(e.code === 'EADDRINUSE' ? 0 : 1))
