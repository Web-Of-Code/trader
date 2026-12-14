/**
 * Local bridge: relays RPC between the MCP server (role "mcp") and the browser
 * chart (role "browser"), and caches the latest small chart-state snapshot.
 * Binds to 127.0.0.1 only. Exported as startBridge() so Electron can run it in-process; bridge.ts is the standalone entry.
 */
import { WebSocketServer, type WebSocket } from 'ws'

export const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? 8787)
const RPC_TIMEOUT_MS = 8000

type Role = 'browser' | 'mcp'
interface Msg {
  t: string
  [k: string]: unknown
}

let browser: WebSocket | null = null
let state: unknown = null
let stateAt = 0
let nextId = 1
/** Pending RPCs: bridge id -> where to send the answer. */
const pending = new Map<number, { mcp: WebSocket; mcpId: unknown; timer: NodeJS.Timeout }>()

const send = (ws: WebSocket, m: Msg) => {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m))
}

function failPendingFor(ws: WebSocket, error: string) {
  for (const [id, p] of pending) {
    if (p.mcp === ws) {
      clearTimeout(p.timer)
      pending.delete(id)
    }
  }
  void error
}

/** Start the bridge. onError gets listen errors (e.g. EADDRINUSE); standalone use exits, Electron ignores. */
export function startBridge(port = BRIDGE_PORT, onError?: (e: NodeJS.ErrnoException) => void): WebSocketServer {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port,
    // Browsers always send Origin; only accept pages served from this machine or the Electron app.
    verifyClient: ({ origin }: { origin?: string }) => {
      if (!origin) return true // non-browser clients (the MCP server)
      if (origin === 'app://trader') return true // the Electron app (electron/main.ts)
      try {
        const h = new URL(origin).hostname
        return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost')
      } catch {
        return false
      }
    },
  })

  wss.on('connection', (ws) => {
    let role: Role | null = null

    ws.on('message', (raw) => {
      let m: Msg
      try {
        m = JSON.parse(raw.toString()) as Msg
      } catch {
        return
      }
      if (m.t === 'hello') {
        role = m.role === 'browser' ? 'browser' : m.role === 'mcp' ? 'mcp' : null
        if (role === 'browser') {
          if (browser && browser !== ws) browser.close(4000, 'replaced by a newer tab')
          browser = ws
          console.error('[bridge] browser connected')
        }
        send(ws, { t: 'welcome', browser: browser !== null })
        return
      }
      if (role === 'browser') {
        if (m.t === 'state') {
          state = m.state
          stateAt = Date.now()
        } else if (m.t === 'res') {
          const p = pending.get(m.id as number)
          if (!p) return
          clearTimeout(p.timer)
          pending.delete(m.id as number)
          send(p.mcp, { t: 'res', id: p.mcpId, ok: m.ok, result: m.result, error: m.error })
        }
      } else if (role === 'mcp' && m.t === 'req') {
        if (m.method === 'bridge.state') {
          send(ws, {
            t: 'res',
            id: m.id,
            ok: true,
            result: { browserConnected: browser !== null, stateAgeMs: state ? Date.now() - stateAt : null, state },
          })
          return
        }
        if (!browser || browser.readyState !== browser.OPEN) {
          send(ws, { t: 'res', id: m.id, ok: false, error: 'No chart is connected. Open the app in the browser (npm run dev).' })
          return
        }
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          send(ws, { t: 'res', id: m.id, ok: false, error: 'Chart did not answer in time.' })
        }, RPC_TIMEOUT_MS)
        pending.set(id, { mcp: ws, mcpId: m.id, timer })
        send(browser, { t: 'req', id, method: m.method, params: m.params })
      }
    })

    ws.on('close', () => {
      if (ws === browser) {
        browser = null
        state = null
        console.error('[bridge] browser disconnected')
      }
      failPendingFor(ws, 'closed')
    })
    ws.on('error', () => {})
  })

  wss.on('listening', () => console.error(`[bridge] listening on ws://127.0.0.1:${port}`))
  wss.on('error', (e: NodeJS.ErrnoException) => {
    console.error(`[bridge] ${e.code === 'EADDRINUSE' ? 'already running on port ' + port : e.message}`)
    onError?.(e)
  })
  return wss
}
