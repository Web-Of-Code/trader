import type { Candle, CandleRange, ExchangeAdapter, MarketSymbol, Timeframe } from './types'
import { LiveBook } from './book'
import { createMux, groupBy, type Topic } from './mux'
import { netFetch, ORIGIN } from './net'

// Kraken REST sends no CORS headers; the Vite dev/preview server and the Electron shell proxy
// /api/kraken to api.kraken.com. Absolute so it resolves from the worker too.
const REST = `${ORIGIN}/api/kraken`
const WS = 'wss://ws.kraken.com/v2'

/** Levels shown. */
const BOOK_DEPTH = 15
/** Levels subscribed: deeper than shown so price grouping has data to sum. */
const BOOK_SUB_DEPTH = 100

interface KrTopic extends Topic {
  channel: string
  symbol: string
  /** Extra subscribe params (interval, depth, snapshot). */
  params: Record<string, unknown>
}
const topic = (channel: string, symbol: string, params: Record<string, unknown> = {}): KrTopic => ({
  key: `${channel}:${symbol}:${JSON.stringify(params)}`,
  channel,
  symbol,
  params,
})
/** One shared socket for every Kraken feed; one (un)subscribe message per channel and params. */
const mux = createMux<KrTopic>(WS, (op, ts) =>
  groupBy(ts, (t) => `${t.channel}|${JSON.stringify(t.params)}`).map((g) => {
    // `snapshot` is only valid on subscribe.
    const { snapshot, ...rest } = g[0].params
    const params = op === 'subscribe' ? { ...rest, ...(snapshot === undefined ? {} : { snapshot }) } : rest
    return { method: op, params: { channel: g[0].channel, symbol: g.map((t) => t.symbol), ...params } }
  }),
)

const INTERVAL_MIN: Record<Timeframe, number> = { '1m': 1, '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1D': 1440 }

/** App id ("BTC-USD") <-> Kraken naming (BTC is XBT, DOGE is XDG). */
const toKrakenBase = (b: string) => (b === 'BTC' ? 'XBT' : b === 'DOGE' ? 'XDG' : b)
const fromKrakenBase = (b: string) => (b === 'XBT' ? 'BTC' : b === 'XDG' ? 'DOGE' : b)

function split(symbol: string) {
  const [base, quote] = symbol.split('-')
  return { base: toKrakenBase(base), quote }
}
// WebSocket v2 uses standard tickers (BTC/USD), unlike REST (XBTUSD).
const wsName = (symbol: string) => symbol.replace('-', '/')
const restName = (symbol: string) => {
  const { base, quote } = split(symbol)
  return `${base}${quote}`
}

async function getResult<T>(path: string): Promise<T> {
  const res = await netFetch(`${REST}${path}`, { signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`)
  const body = (await res.json()) as { error: string[]; result: T }
  if (body.error?.length) throw new Error(`Kraken: ${body.error.join(', ')}`)
  return body.result
}

interface AssetPair {
  wsname?: string
  status?: string
}

interface WsOhlc {
  symbol: string
  open: number
  high: number
  low: number
  close: number
  volume: number
  interval_begin: string
}

export const kraken: ExchangeAdapter = {
  id: 'kraken',
  name: 'Kraken',

  async ping() {
    try {
      const res = await netFetch(`${REST}/0/public/Time`, { signal: AbortSignal.timeout(8000) })
      return res.ok
    } catch {
      return false
    }
  },

  async getSymbols(): Promise<MarketSymbol[]> {
    const pairs = await getResult<Record<string, AssetPair>>('/0/public/AssetPairs')
    const out: MarketSymbol[] = []
    for (const p of Object.values(pairs)) {
      if (!p.wsname || p.status !== 'online') continue
      const [rawBase, quote] = p.wsname.split('/')
      if (quote !== 'USD') continue
      const base = fromKrakenBase(rawBase)
      out.push({ id: `${base}-${quote}`, base, quote })
    }
    return out
  },

  async getCandles(symbol, tf, range: CandleRange = {}) {
    // Kraken only serves the latest 720 candles; `before` just trims that window.
    const result = await getResult<Record<string, unknown>>(
      `/0/public/OHLC?pair=${restName(symbol)}&interval=${INTERVAL_MIN[tf]}`,
    )
    const key = Object.keys(result).find((k) => k !== 'last')
    if (!key) throw new Error(`Kraken: no OHLC data for ${symbol}`)
    const rows = result[key] as (string | number)[][]
    // Row: [time, open, high, low, close, vwap, volume, count], ascending.
    let candles: Candle[] = rows.map((r) => ({
      time: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[6]),
    }))
    if (range.before !== undefined) candles = candles.filter((c) => c.time < range.before!)
    return range.limit ? candles.slice(-range.limit) : candles
  },

  subscribeCandles(symbol, tf, onCandle, onState) {
    const pair = wsName(symbol)
    const interval = INTERVAL_MIN[tf]
    return mux.add({
      topics: [topic('ohlc', pair, { interval })],
      onState,
      onMessage: (data) => {
        const m = data as { channel?: string; type?: string; data?: (WsOhlc & { interval?: number })[] }
        if (m.channel !== 'ohlc' || !m.data) return
        // The shared socket may carry other intervals of the same pair.
        if (m.data[0]?.interval !== undefined && m.data[0].interval !== interval) return
        const rows = m.type === 'snapshot' ? [...m.data].sort((a, b) => a.interval_begin.localeCompare(b.interval_begin)) : m.data
        for (const r of rows) {
          if (r.symbol !== pair) continue
          onCandle({
            time: Math.floor(Date.parse(r.interval_begin) / 1000),
            open: r.open,
            high: r.high,
            low: r.low,
            close: r.close,
            volume: r.volume,
          })
        }
      },
    })
  },

  subscribeOrderBook(symbol, onChange, onState) {
    const pair = wsName(symbol)
    const book = new LiveBook(BOOK_DEPTH)
    return mux.add({
      topics: [topic('book', pair, { depth: BOOK_SUB_DEPTH })],
      onState,
      onOpen: () => book.clear(),
      onMessage: (data) => {
        const m = data as {
          channel?: string
          type?: string
          data?: { symbol: string; bids?: { price: number; qty: number }[]; asks?: { price: number; qty: number }[] }[]
        }
        if (m.channel !== 'book' || !m.data || !m.data.some((d) => d.symbol === pair)) return
        for (const d of m.data) {
          if (d.symbol !== pair) continue
          if (m.type === 'snapshot') book.clear()
          for (const l of d.bids ?? []) book.set('bid', l.price, l.qty)
          for (const l of d.asks ?? []) book.set('ask', l.price, l.qty)
        }
        onChange(book.read)
      },
    })
  },

  subscribeTrades(symbol, onTrade, onState) {
    const pair = wsName(symbol)
    return mux.add({
      topics: [topic('trade', pair, { snapshot: true })],
      onState,
      onMessage: (data) => {
        const m = data as {
          channel?: string
          data?: { symbol: string; side: 'buy' | 'sell'; price: number; qty: number; trade_id: number; timestamp: string }[]
        }
        if (m.channel !== 'trade' || !m.data) return
        const rows = [...m.data].sort((a, b) => a.timestamp.localeCompare(b.timestamp))
        for (const r of rows) {
          if (r.symbol !== pair) continue
          onTrade({
            id: String(r.trade_id),
            time: Math.floor(Date.parse(r.timestamp) / 1000),
            price: r.price,
            size: r.qty,
            side: r.side,
          })
        }
      },
    })
  },

  subscribeTickers(symbols, onTicker, onState) {
    if (symbols.length === 0) return () => {}
    const byWs = new Map(symbols.map((s) => [wsName(s), s]))
    return mux.add({
      topics: [...byWs.keys()].map((s) => topic('ticker', s)),
      onState,
      onMessage: (data) => {
        const m = data as {
          channel?: string
          data?: { symbol: string; last: number; change_pct: number; volume: number }[]
        }
        if (m.channel !== 'ticker' || !m.data) return
        for (const r of m.data) {
          const id = byWs.get(r.symbol)
          if (!id) continue
          onTicker(id, {
            price: r.last,
            open24h: r.last / (1 + (r.change_pct ?? 0) / 100),
            volume24h: r.volume,
          })
        }
      },
    })
  },
}
