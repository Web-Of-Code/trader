/**
 * Electron main process. Serves the built app (dist/) from the privileged `app://trader` scheme,
 * proxies app://trader/api/kraken to api.kraken.com (replaces the Vite dev proxy), and runs the
 * Claude bridge in-process. Bundled to dist-electron/main.mjs by scripts/build-electron.mjs.
 *
 * Until O4 the app was served over http://127.0.0.1:17878 (random port if taken, which lost saved
 * settings). On first start, localStorage from that origin is copied once into app://trader.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { app, BrowserWindow, clipboard, dialog, Menu, protocol, shell } from 'electron'
import { startBridge } from '../bridge/server.ts'

const ORIGIN = 'app://trader'
/** Origin used before O4; read once for the localStorage migration. */
const LEGACY_PORT = 17878
const KRAKEN = 'https://api.kraken.com'
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

const appRoot = app.getAppPath() // .../resources/app.asar when packaged, project root in dev
const distDir = path.join(appRoot, 'dist')
const iconPath = path.join(distDir, 'logo.png')

// Must run before `ready`. `codeCache` lets V8 cache compiled scripts for this scheme.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, codeCache: true } },
])

async function proxyKraken(req: Request, url: URL): Promise<Response> {
  try {
    const target = KRAKEN + url.pathname.replace(/^\/api\/kraken/, '') + url.search
    const r = await fetch(target, { method: req.method === 'POST' ? 'POST' : 'GET', headers: { 'user-agent': 'trader-app' } })
    return new Response(await r.arrayBuffer(), {
      status: r.status,
      headers: { 'content-type': r.headers.get('content-type') ?? 'application/json' },
    })
  } catch (e) {
    return Response.json({ error: [`proxy: ${String(e)}`] }, { status: 502 })
  }
}

/** Blank page used only while copying localStorage between origins. */
const MIGRATE_PATH = '/__migrate'
const BLANK = '<!doctype html><meta charset="utf-8"><title>migrate</title>'

async function serveStatic(url: URL): Promise<Response> {
  if (url.pathname === MIGRATE_PATH) return new Response(BLANK, { headers: { 'content-type': MIME['.html'] } })
  let file = path.normalize(path.join(distDir, decodeURIComponent(url.pathname)))
  if (!file.startsWith(distDir)) return new Response(null, { status: 403 })
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(distDir, 'index.html')
  const body = await fs.promises.readFile(file)
  return new Response(body, { headers: { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' } })
}

function registerAppProtocol() {
  protocol.handle('app', (req) => {
    const url = new URL(req.url)
    if (url.host !== 'trader') return new Response(null, { status: 404 })
    return url.pathname.startsWith('/api/kraken') ? proxyKraken(req, url) : serveStatic(url)
  })
}

/**
 * One-time copy of localStorage (settings, watchlist, drawings) from the pre-O4 origin
 * http://127.0.0.1:17878 into app://trader. Keys already present in the new origin win.
 * Retried on the next start if the old origin could not be read (port busy).
 */
async function migrateLocalStorage() {
  const flag = path.join(app.getPath('userData'), 'storage-migrated-v1')
  if (fs.existsSync(flag)) return
  let entries: [string, string][]
  const server = http.createServer((_req, res) => res.writeHead(200, { 'content-type': MIME['.html'] }).end(BLANK))
  const hidden = () => new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(LEGACY_PORT, '127.0.0.1', resolve)
    })
    const w = hidden()
    try {
      await w.loadURL(`http://127.0.0.1:${LEGACY_PORT}${MIGRATE_PATH}`)
      entries = await w.webContents.executeJavaScript('Object.entries(localStorage)')
    } finally {
      w.destroy()
    }
  } catch {
    return
  } finally {
    server.close()
  }
  if (entries.length > 0) {
    const w = hidden()
    try {
      await w.loadURL(ORIGIN + MIGRATE_PATH)
      await w.webContents.executeJavaScript(
        `for (const [k, v] of ${JSON.stringify(entries)}) if (localStorage.getItem(k) === null) localStorage.setItem(k, v)`,
      )
    } finally {
      w.destroy()
    }
  }
  fs.writeFileSync(flag, `${new Date().toISOString()} copied ${entries.length} keys\n`)
}

/**
 * Command a user pastes into a terminal to register the installed MCP server with Claude Code.
 * Preferred: system Node runs the bundled script, so nothing in the install folder stays locked and
 * installing an update never has to stop a running MCP server (Claude Code does not restart one).
 * Fallback for machines without Node: Trader.exe doubles as Node (locks the install folder).
 */
function mcpCommands(): { node: string; fallback: string } {
  const script = path.join(process.resourcesPath, 'mcp', 'mcp.mjs')
  return {
    node: `claude mcp add trader-chart -- node "${script}"`,
    fallback: `claude mcp add trader-chart --env ELECTRON_RUN_AS_NODE=1 -- "${process.execPath}" "${script}"`,
  }
}

function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'quit' }] },
      {
        label: 'Help',
        submenu: [
          {
            label: 'Copy Claude Code MCP setup command',
            click: () => {
              const c = mcpCommands()
              clipboard.writeText(c.node)
              void dialog.showMessageBox({
                message: 'Copied. Paste it into a terminal once to let Claude Code use the Trader chart.',
                detail: `${c.node}

Needs Node.js on PATH. Without Node, use instead (app updates will then need Claude Code sessions restarted):
${c.fallback}`,
              })
            },
          },
          { label: 'Chart data by TradingView Lightweight Charts', click: () => void shell.openExternal('https://www.tradingview.com/') },
        ],
      },
    ]),
  )
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let win: BrowserWindow | null = null
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  void app.whenReady().then(async () => {
    // Bridge: if another bridge already owns the port, the chart connects to that one.
    startBridge(undefined, () => {})
    registerAppProtocol()
    buildMenu()
    win = new BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 900,
      minHeight: 600,
      backgroundColor: '#0b0e14',
      icon: iconPath,
      title: 'Trader',
      show: false, // shown on ready-to-show: no blank flash
      webPreferences: { contextIsolation: true, sandbox: true, v8CacheOptions: 'bypassHeatCheck' },
    })
    win.once('ready-to-show', () => win?.show())
    win.webContents.setWindowOpenHandler(({ url }) => {
      void shell.openExternal(url)
      return { action: 'deny' }
    })
    // The (hidden) main window exists before migrating, so closing the migration windows does
    // not trigger window-all-closed.
    await migrateLocalStorage()
    void win.loadURL(`${ORIGIN}/`)
    win.on('closed', () => (win = null))
  })

  app.on('window-all-closed', () => app.quit())
}
