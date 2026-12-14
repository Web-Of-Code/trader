/**
 * Messages between the UI thread (`client.ts`) and the data-engine Worker (`engine.worker.ts`).
 * Everything is structured-cloned, never JSON. Candle history and the order book travel as
 * transferable Float64Arrays; live data arrives pre-throttled (candles about every 40 ms,
 * book, trades and tickers on the 250 ms UI tick).
 */
import type { FeedStatus } from '../exchanges/feed'
import type { PanelStatus } from '../exchanges/panels'
import type { BookLevel, ExchangeAdapter, OrderBook, Ticker, Timeframe, Trade } from '../exchanges/types'

/** Request/response calls (one reply per `rid`). */
export type Call =
  | { op: 'symbols' }
  | { op: 'health' }
  | { op: 'prefetch'; symbol: string; tf: Timeframe }
  | { op: 'older'; id: number; before: number }
  /** Dev only: live sockets in the worker. */
  | { op: 'sockets' }
  /** Dev only: close live sockets whose URL contains `match`; replies with the count. */
  | { op: 'drop'; match: string }
  /** Dev only: fail REST and WebSocket URLs containing any of these strings. */
  | { op: 'block'; patterns: string[] }

export type ToWorker =
  | { t: 'init'; perf: boolean }
  | ({ t: 'call'; rid: number } & Call)
  | { t: 'feed'; id: number; symbol: string; tf: Timeframe }
  /** `step`: price grouping bucket width, 0 = none. */
  | { t: 'book'; id: number; symbol: string; step: number }
  | { t: 'bookStep'; id: number; step: number }
  | { t: 'trades'; id: number; symbol: string }
  | { t: 'tickers'; id: number; symbols: string[] }
  | { t: 'stop'; id: number }

export type FromWorker =
  | { t: 'reply'; rid: number; ok: true; value: unknown }
  | { t: 'reply'; rid: number; ok: false; error: string }
  /** Full candle history, packed (see `packCandles`). */
  | { t: 'snap'; id: number; bars: Float64Array; exchange: ExchangeAdapter['id']; refresh: boolean }
  /** Live candle updates since the last message, ascending, packed. */
  | { t: 'candles'; id: number; bars: Float64Array }
  | { t: 'feedStatus'; id: number; s: FeedStatus }
  | { t: 'panelStatus'; id: number; s: PanelStatus }
  /** Panel subscription moved to another exchange: drop what is shown. */
  | { t: 'reset'; id: number }
  /** Top of book, packed by `packBook`. */
  | { t: 'book'; id: number; levels: Float64Array }
  /** New trades since the last tick, oldest first, already de-duplicated. */
  | { t: 'trades'; id: number; trades: Trade[] }
  | { t: 'tickers'; id: number; tickers: Record<string, Ticker> }
  /** WebSocket traffic since the last report, for the perf overlay. */
  | { t: 'perf'; messages: number; bytes: number }

/** [bidCount, askCount, spread (NaN if unknown), bid price, bid size, ..., ask price, ask size, ...] */
export function packBook(b: OrderBook): Float64Array {
  const a = new Float64Array(3 + 2 * (b.bids.length + b.asks.length))
  a[0] = b.bids.length
  a[1] = b.asks.length
  a[2] = b.spread ?? NaN
  let j = 3
  for (const l of b.bids) {
    a[j++] = l.price
    a[j++] = l.size
  }
  for (const l of b.asks) {
    a[j++] = l.price
    a[j++] = l.size
  }
  return a
}

export function unpackBook(a: Float64Array): OrderBook {
  const side = (n: number, j: number): BookLevel[] => {
    const out: BookLevel[] = new Array(n)
    for (let i = 0; i < n; i++, j += 2) out[i] = { price: a[j], size: a[j + 1] }
    return out
  }
  const nb = a[0]
  return { bids: side(nb, 3), asks: side(a[1], 3 + 2 * nb), spread: Number.isNaN(a[2]) ? undefined : a[2] }
}
