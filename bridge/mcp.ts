/**
 * MCP stdio server. Claude Code spawns this; it talks to the chart through the local bridge.
 * All logging goes to stderr (stdout is the MCP protocol channel).
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import WebSocket from 'ws'
import { z } from 'zod'
import { findLevels, findSwings, indicator, type Candle } from './analysis.ts'

const PORT = Number(process.env.BRIDGE_PORT ?? 8787)
const URL_ = `ws://127.0.0.1:${PORT}`
const CLAUDE_COLOR = '#c084fc'

// ---------- bridge connection (auto-starts the bridge if it is not running) ----------

let sock: WebSocket | null = null
let nextId = 1
const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

function openSocket(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL_)
    ws.once('open', () => {
      ws.send(JSON.stringify({ t: 'hello', role: 'mcp' }))
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString()) as { t: string; id: number; ok: boolean; result: unknown; error: string }
        if (m.t !== 'res') return
        const w = waiting.get(m.id)
        if (!w) return
        waiting.delete(m.id)
        if (m.ok) w.resolve(m.result)
        else w.reject(new Error(m.error))
      })
      ws.on('close', () => {
        if (sock === ws) sock = null
        for (const w of waiting.values()) w.reject(new Error('Bridge connection lost.'))
        waiting.clear()
      })
      resolve(ws)
    })
    ws.once('error', reject)
  })
}

function startBridge() {
  const here = fileURLToPath(import.meta.url)
  if (here.endsWith('.mjs')) {
    // Installed app: bundled next to this file. Runs on whatever started this script: system Node
    // (preferred registration) or Trader.exe, which doubles as Node with ELECTRON_RUN_AS_NODE.
    const script = path.join(path.dirname(here), 'bridge.mjs')
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    spawn(process.execPath, [script], { detached: true, stdio: 'ignore', windowsHide: true, env }).unref()
    return
  }
  const script = fileURLToPath(new URL('./bridge.ts', import.meta.url))
  const child = spawn(process.execPath, ['--import', 'tsx', script], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
}

async function connect(): Promise<WebSocket> {
  if (sock && sock.readyState === WebSocket.OPEN) return sock
  try {
    sock = await openSocket()
  } catch {
    startBridge()
    let last: unknown
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300))
      try {
        sock = await openSocket()
        return sock
      } catch (e) {
        last = e
      }
    }
    throw new Error(`Cannot reach the bridge on ${URL_}: ${String(last)}`)
  }
  return sock
}

async function rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const ws = await connect()
  const id = nextId++
  return new Promise<T>((resolve, reject) => {
    waiting.set(id, { resolve: resolve as (v: unknown) => void, reject })
    ws.send(JSON.stringify({ t: 'req', id, method, params }))
  })
}

// ---------- helpers ----------

type Time = number | string
const timeSchema = z
  .union([z.number(), z.string()])
  .describe('Unix seconds, or an ISO-8601 string such as 2026-11-05T14:00:00Z')

function toUnix(t: Time): number {
  const v = typeof t === 'number' ? (t > 1e12 ? t / 1000 : t) : Date.parse(t) / 1000
  if (!Number.isFinite(v)) throw new Error(`Bad time: ${String(t)}`)
  return Math.floor(v)
}

const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] })
const fail = (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] })
const wrap =
  <A>(fn: (a: A) => Promise<unknown>) =>
  async (a: A) => {
    try {
      return text(await fn(a))
    } catch (e) {
      return fail(e)
    }
  }

interface ChartState {
  symbol: string
  timeframe: string
  lastCandle: Candle | null
  firstTime: number | null
  candleCount: number
}

async function candlesOf(limit?: number) {
  return rpc<{ symbol: string; timeframe: string; total: number; candles: Candle[] }>('getCandles', { limit: limit ?? 600 })
}

/** Reject draws aimed at a symbol other than the one on screen. */
async function guardSymbol(symbol?: string) {
  const st = await rpc<ChartState>('getState')
  if (symbol && symbol.toUpperCase() !== st.symbol.toUpperCase()) {
    throw new Error(`The chart currently shows ${st.symbol}, not ${symbol}. Ask the user to switch symbols first.`)
  }
  return st
}

const symbolArg = z.string().optional().describe('Optional safety check: fails if the chart shows a different symbol, e.g. BTC-USD')
const labelArg = z.string().max(80).optional()
const colorArg = z.string().regex(/^#[0-9a-fA-F]{3,6}$/).optional().describe(`Hex colour; default ${CLAUDE_COLOR}`)

async function add(drawing: { type: string; points: { time: number; price: number }[]; label?: string; color?: string }) {
  return rpc('addDrawing', { drawing: { ...drawing, label: drawing.label ?? '', color: drawing.color ?? CLAUDE_COLOR, owner: 'claude' } })
}

// ---------- tools ----------

const server = new McpServer({ name: 'trader-chart', version: '1.0.0' })

server.registerTool(
  'get_chart_state',
  { description: 'Symbol, timeframe, exchange, last candle, visible time range, enabled indicators and Claude drawing count of the live chart.', inputSchema: {} },
  wrap(async () => {
    const b = await rpc<{ browserConnected: boolean }>('bridge.state')
    if (!b.browserConnected) return { connected: false, hint: 'Open the app in the browser (npm run dev).' }
    return { connected: true, ...(await rpc<object>('getState')) }
  }),
)

server.registerTool(
  'get_candles',
  {
    description: 'Most recent OHLCV candles of the chart (oldest first). Time is unix seconds UTC.',
    inputSchema: { limit: z.number().int().min(1).max(2000).default(200).describe('How many most recent candles') },
  },
  wrap(async ({ limit }) => candlesOf(limit)),
)

server.registerTool(
  'get_indicators',
  {
    description: 'Compute an indicator over the chart candles and return its last few values.',
    inputSchema: {
      name: z.enum(['sma', 'ema', 'rsi', 'bollinger', 'macd']),
      period: z.number().int().min(2).max(500).optional(),
      mult: z.number().optional().describe('Bollinger std-dev multiplier'),
      fast: z.number().int().optional(),
      slow: z.number().int().optional(),
      signal: z.number().int().optional(),
      tail: z.number().int().min(1).max(100).default(5).describe('How many latest values to return'),
    },
  },
  wrap(async ({ tail, ...req }) => {
    const c = await candlesOf(2000)
    return { symbol: c.symbol, timeframe: c.timeframe, ...indicator(c.candles, req, tail) }
  }),
)

server.registerTool(
  'find_swings',
  {
    description: 'Swing highs and lows (fractal pivots: strictest extreme within `window` bars on each side).',
    inputSchema: {
      window: z.number().int().min(2).max(30).default(5),
      limit: z.number().int().min(1).max(200).default(30).describe('Most recent N swings'),
    },
  },
  wrap(async ({ window, limit }) => {
    const c = await candlesOf(2000)
    return { symbol: c.symbol, timeframe: c.timeframe, swings: findSwings(c.candles, window).slice(-limit) }
  }),
)

server.registerTool(
  'find_levels',
  {
    description: 'Support and resistance levels: swing prices clustered within a tolerance, ranked by number of touches.',
    inputSchema: {
      window: z.number().int().min(2).max(30).default(5),
      tolerance_pct: z.number().min(0.05).max(5).default(0.4).describe('Cluster width as % of price'),
      min_touches: z.number().int().min(2).max(10).default(2),
      max_levels: z.number().int().min(1).max(20).default(8),
    },
  },
  wrap(async ({ window, tolerance_pct, min_touches, max_levels }) => {
    const c = await candlesOf(2000)
    const levels = findLevels(c.candles, { window, tolerancePct: tolerance_pct, minTouches: min_touches, max: max_levels })
    return { symbol: c.symbol, timeframe: c.timeframe, lastClose: c.candles.at(-1)?.close, levels }
  }),
)

server.registerTool(
  'draw_horizontal',
  {
    description: 'Draw a horizontal line (support/resistance) on the Claude layer at a price.',
    inputSchema: { price: z.number().positive(), label: labelArg, color: colorArg, symbol: symbolArg },
  },
  wrap(async ({ price, label, color, symbol }) => {
    const st = await guardSymbol(symbol)
    const t = st.lastCandle?.time ?? Math.floor(Date.now() / 1000)
    return add({ type: 'hline', points: [{ time: t, price }], label, color })
  }),
)

server.registerTool(
  'draw_trendline',
  {
    description: 'Draw a trend line between two (time, price) points on the Claude layer.',
    inputSchema: {
      start_time: timeSchema,
      start_price: z.number().positive(),
      end_time: timeSchema,
      end_price: z.number().positive(),
      label: labelArg,
      color: colorArg,
      symbol: symbolArg,
    },
  },
  wrap(async (a) => {
    await guardSymbol(a.symbol)
    return add({
      type: 'trend',
      points: [
        { time: toUnix(a.start_time), price: a.start_price },
        { time: toUnix(a.end_time), price: a.end_price },
      ],
      label: a.label,
      color: a.color,
    })
  }),
)

server.registerTool(
  'draw_fib',
  {
    description: 'Draw a Fibonacci retracement from a start swing to an end swing on the Claude layer.',
    inputSchema: {
      start_time: timeSchema,
      start_price: z.number().positive(),
      end_time: timeSchema,
      end_price: z.number().positive(),
      label: labelArg,
      color: colorArg,
      symbol: symbolArg,
    },
  },
  wrap(async (a) => {
    await guardSymbol(a.symbol)
    return add({
      type: 'fib',
      points: [
        { time: toUnix(a.start_time), price: a.start_price },
        { time: toUnix(a.end_time), price: a.end_price },
      ],
      label: a.label,
      color: a.color,
    })
  }),
)

server.registerTool(
  'draw_zone',
  {
    description: 'Draw a rectangle zone (supply/demand, range) between two times and two prices on the Claude layer.',
    inputSchema: {
      start_time: timeSchema,
      end_time: timeSchema,
      top_price: z.number().positive(),
      bottom_price: z.number().positive(),
      label: labelArg,
      color: colorArg,
      symbol: symbolArg,
    },
  },
  wrap(async (a) => {
    await guardSymbol(a.symbol)
    return add({
      type: 'rect',
      points: [
        { time: toUnix(a.start_time), price: a.top_price },
        { time: toUnix(a.end_time), price: a.bottom_price },
      ],
      label: a.label,
      color: a.color,
    })
  }),
)

server.registerTool(
  'annotate',
  {
    description: 'Place a short text note at a (time, price) on the Claude layer. Time defaults to the latest candle.',
    inputSchema: { text: z.string().min(1).max(80), price: z.number().positive(), time: timeSchema.optional(), color: colorArg, symbol: symbolArg },
  },
  wrap(async (a) => {
    const st = await guardSymbol(a.symbol)
    const t = a.time !== undefined ? toUnix(a.time) : (st.lastCandle?.time ?? Math.floor(Date.now() / 1000))
    return add({ type: 'text', points: [{ time: t, price: a.price }], label: a.text, color: a.color })
  }),
)

server.registerTool(
  'list_drawings',
  { description: 'List the Claude-layer drawings on the current symbol (JSON). The user\'s own drawings are not exposed.', inputSchema: {} },
  wrap(async () => rpc('listDrawings')),
)

server.registerTool(
  'clear_claude_drawings',
  {
    description: 'Delete all Claude-layer drawings on the current symbol, or just one by id. Never touches the user\'s drawings.',
    inputSchema: { id: z.string().optional().describe('Only delete this drawing id') },
  },
  wrap(async ({ id }) => (id ? rpc('removeDrawing', { id }) : rpc('clearClaude'))),
)

await server.connect(new StdioServerTransport())
console.error('[mcp] trader-chart ready')
