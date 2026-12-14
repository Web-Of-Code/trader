import type { Candle, CandleRange, ExchangeAdapter, MarketSymbol, Timeframe } from './types'
import { LiveBook } from './book'
import { createMux, groupBy, type Topic } from './mux'
import { netFetch } from './net'

const REST = 'https://api.exchange.coinbase.com'
const WS = 'wss://ws-feed.exchange.coinbase.com'

const BOOK_DEPTH = 15

interface CbTopic extends Topic {
  channel: string
  product: string
}
/** Topics for a channel on some products, plus `heartbeat` so the stale watchdog stays fed. */
const topics = (channel: string, products: string[]): CbTopic[] =>
  products.flatMap((product) => [
    { key: `${channel}:${product}`, channel, product },
    { key: `heartbeat:${product}`, channel: 'heartbeat', product },
  ])
/** One shared socket for every Coinbase feed; one (un)subscribe message per channel. */
const mux = createMux<CbTopic>(WS, (op, ts) =>
  groupBy(ts, (t) => t.channel).map((g) => ({ type: op, product_ids: g.map((t) => t.product), channels: [g[0].channel] })),
)

/** Seconds per candle for each timeframe. 4h is built from 1h (Coinbase has no native 4h). */
const TF_SECONDS: Record<Timeframe, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1D': 86400,
}
/** Granularity actually requested from Coinbase. */
const GRANULARITY: Record<Timeframe, number> = { ...TF_SECONDS, '4h': 3600 }
const PAGE = 300 // Coinbase max candles per request
const DEFAULT_LIMIT = 300

async function getJson<T>(url: string): Promise<T> {
  const res = await netFetch(url, { signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new Error(`Coinbase HTTP ${res.status}`)
  return (await res.json()) as T
}

/** Parallel page requests; Coinbase allows about 10 public requests per second. */
const PAGE_CONCURRENCY = 3

/** One time window of candles, ascending. Retries once on HTTP 429. */
async function fetchWindow(symbol: string, gran: number, start: number, end: number): Promise<Candle[]> {
  const url =
    `${REST}/products/${symbol}/candles?granularity=${gran}` +
    `&start=${new Date(start * 1000).toISOString()}&end=${new Date((end - 1) * 1000).toISOString()}`
  let rows: number[][]
  try {
    rows = await getJson<number[][]>(url)
  } catch (e) {
    if (!(e instanceof Error) || !e.message.endsWith('429')) throw e
    await new Promise((r) => setTimeout(r, 600))
    rows = await getJson<number[][]>(url)
  }
  // Row: [time, low, high, open, close, volume], newest first.
  return rows.map(([time, low, high, open, close, volume]) => ({ time, open, high, low, close, volume })).reverse()
}

/**
 * Fetches `total` candles of `gran` seconds ending before `before` (or up to the live bar), ascending.
 * The span is split into fixed time windows fetched a few at a time in parallel, instead of
 * one page after another. Windows with no trades simply return fewer candles.
 */
async function fetchRaw(symbol: string, gran: number, total: number, before?: number): Promise<Candle[]> {
  // Exclusive end: the start of the bar after the live one (Coinbase accepts an end in the future).
  const end = before ?? (Math.floor(Date.now() / 1000 / gran) + 1) * gran
  const windows: [number, number][] = []
  for (let done = 0; done < total; done += PAGE) {
    const e = end - done * gran
    windows.push([e - Math.min(PAGE, total - done) * gran, e])
  }
  const pages: Candle[][] = new Array(windows.length)
  let next = 0
  const worker = async () => {
    while (next < windows.length) {
      const i = next++
      pages[i] = await fetchWindow(symbol, gran, windows[i][0], windows[i][1])
    }
  }
  await Promise.all(Array.from({ length: Math.min(PAGE_CONCURRENCY, windows.length) }, worker))
  // Windows are newest first; each page is ascending.
  const out: Candle[] = []
  let last = -Infinity
  for (let i = pages.length - 1; i >= 0; i--) {
    for (const c of pages[i]) {
      if (c.time > last) {
        out.push(c)
        last = c.time
      }
    }
  }
  // Older pages of a quiet market can be empty; look a few windows further back before the
  // caller treats an empty result as the end of history.
  if (out.length === 0 && before !== undefined) {
    let e = windows[windows.length - 1][0]
    for (let k = 0; k < 3; k++) {
      const page = await fetchWindow(symbol, gran, e - PAGE * gran, e)
      if (page.length) return page
      e -= PAGE * gran
    }
  }
  return out
}

function aggregate(candles: Candle[], seconds: number): Candle[] {
  const out: Candle[] = []
  for (const c of candles) {
    const t = Math.floor(c.time / seconds) * seconds
    const last = out[out.length - 1]
    if (last && last.time === t) {
      last.high = Math.max(last.high, c.high)
      last.low = Math.min(last.low, c.low)
      last.close = c.close
      last.volume += c.volume
    } else {
      out.push({ ...c, time: t })
    }
  }
  return out
}

interface Product {
  id: string
  base_currency: string
  quote_currency: string
  status: string
  trading_disabled: boolean
}

export const coinbase: ExchangeAdapter = {
  id: 'coinbase',
  name: 'Coinbase',

  async ping() {
    try {
      const res = await netFetch(`${REST}/time`, { signal: AbortSignal.timeout(8000) })
      return res.ok
    } catch {
      return false
    }
  },

  async getSymbols(): Promise<MarketSymbol[]> {
    const products = await getJson<Product[]>(`${REST}/products`)
    return products
      .filter((p) => p.quote_currency === 'USD' && p.status === 'online' && !p.trading_disabled)
      .map((p) => ({ id: p.id, base: p.base_currency, quote: p.quote_currency }))
  },

  async getCandles(symbol, tf, range: CandleRange = {}) {
    const limit = range.limit ?? DEFAULT_LIMIT
    if (tf !== '4h') return fetchRaw(symbol, GRANULARITY[tf], limit, range.before)
    const hourly = await fetchRaw(symbol, 3600, limit * 4, range.before)
    const bars = aggregate(hourly, TF_SECONDS['4h'])
    // The oldest bucket is partial when the hourly window starts mid-bucket; the next page refetches it.
    if (bars.length > 1 && hourly.length && hourly[0].time > bars[0].time) bars.shift()
    return bars
  },

  subscribeCandles(symbol, tf, onCandle, onState) {
    const seconds = TF_SECONDS[tf]
    let current: Candle | null = null
    let disposed = false
    let seedGen = 0

    // Re-seed from REST on every (re)connect so a gap during a drop is filled.
    const seed = async () => {
      const gen = ++seedGen
      try {
        const recent = await coinbase.getCandles(symbol, tf, { limit: 3 })
        if (disposed || gen !== seedGen) return
        for (const c of recent) {
          if (!current || c.time >= current.time) {
            current = { ...c }
            onCandle({ ...c })
          }
        }
      } catch {
        /* the next trade still builds a candle from scratch */
      }
    }

    const close = mux.add({
      topics: topics('matches', [symbol]),
      onState,
      onOpen: () => void seed(),
      onMessage: (data) => {
        const m = data as { type?: string; price?: string; size?: string; time?: string; product_id?: string }
        if (m.type !== 'match' || m.product_id !== symbol || !m.price || !m.size || !m.time) return
        const price = Number(m.price)
        const size = Number(m.size)
        const bucket = Math.floor(Date.parse(m.time) / 1000 / seconds) * seconds
        if (current && bucket < current.time) return
        if (current && bucket === current.time) {
          current = {
            ...current,
            high: Math.max(current.high, price),
            low: Math.min(current.low, price),
            close: price,
            volume: current.volume + size,
          }
        } else {
          current = { time: bucket, open: price, high: price, low: price, close: price, volume: size }
        }
        onCandle({ ...current })
      },
    })

    return () => {
      disposed = true
      close()
    }
  },

  subscribeOrderBook(symbol, onChange, onState) {
    // level2 needs auth; level2_batch is public: one snapshot, then batched l2update.
    const book = new LiveBook(BOOK_DEPTH)
    return mux.add({
      topics: topics('level2_batch', [symbol]),
      onState,
      onOpen: () => book.clear(),
      onMessage: (data) => {
        const m = data as {
          type?: string
          product_id?: string
          bids?: string[][]
          asks?: string[][]
          changes?: string[][]
        }
        if (m.product_id !== symbol) return
        if (m.type === 'snapshot') {
          book.clear()
          for (const [p, s] of m.bids ?? []) book.set('bid', Number(p), Number(s))
          for (const [p, s] of m.asks ?? []) book.set('ask', Number(p), Number(s))
          onChange(book.read)
        } else if (m.type === 'l2update') {
          for (const [side, p, s] of m.changes ?? []) book.set(side === 'buy' ? 'bid' : 'ask', Number(p), Number(s))
          onChange(book.read)
        }
      },
    })
  },

  subscribeTrades(symbol, onTrade, onState) {
    return mux.add({
      topics: topics('matches', [symbol]),
      onState,
      onMessage: (data) => {
        const m = data as {
          type?: string
          product_id?: string
          trade_id?: number
          price?: string
          size?: string
          time?: string
          side?: 'buy' | 'sell'
        }
        if ((m.type !== 'match' && m.type !== 'last_match') || m.product_id !== symbol) return
        if (!m.price || !m.size || !m.time) return
        onTrade({
          id: String(m.trade_id ?? m.time),
          time: Math.floor(Date.parse(m.time) / 1000),
          price: Number(m.price),
          size: Number(m.size),
          // Coinbase `side` is the maker side; the taker (aggressor) is the opposite.
          side: m.side === 'buy' ? 'sell' : 'buy',
        })
      },
    })
  },

  subscribeTickers(symbols, onTicker, onState) {
    if (symbols.length === 0) return () => {}
    const wanted = new Set(symbols)
    return mux.add({
      topics: topics('ticker', symbols),
      onState,
      onMessage: (data) => {
        const m = data as { type?: string; product_id?: string; price?: string; open_24h?: string; volume_24h?: string }
        if (m.type !== 'ticker' || !m.product_id || !m.price || !wanted.has(m.product_id)) return
        onTicker(m.product_id, {
          price: Number(m.price),
          open24h: Number(m.open_24h ?? m.price),
          volume24h: Number(m.volume_24h ?? 0),
        })
      },
    })
  },
}
