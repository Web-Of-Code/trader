/**
 * UI-thread side of the data engine. Keeps the call shapes the components used before the
 * exchange layer moved into `engine.worker.ts`; everything here only routes messages.
 */
import { unpackCandles } from '../exchanges/cache'
import type { Feed, FeedHandlers } from '../exchanges/feed'
import type { ExchangeHealth } from '../exchanges/meta'
import type { PanelStatus } from '../exchanges/panels'
import type { MarketSymbol, OrderBook, Ticker, Timeframe, Trade, Unsubscribe } from '../exchanges/types'
import { perfEnabled, perfWsAdd } from '../perf/perf'
import { unpackBook, type Call, type FromWorker, type ToWorker } from './protocol'

type Handler = (m: FromWorker) => void

let worker: Worker | null = null
let nextId = 1
const handlers = new Map<number, Handler>()
const replies = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

function engine(): Worker {
  if (worker) return worker
  const w = new Worker(new URL('./engine.worker.ts', import.meta.url), { type: 'module', name: 'data-engine' })
  w.onmessage = (ev: MessageEvent<FromWorker>) => {
    const m = ev.data
    if (m.t === 'reply') {
      const r = replies.get(m.rid)
      if (!r) return
      replies.delete(m.rid)
      if (m.ok) r.resolve(m.value)
      else r.reject(new Error(m.error))
    } else if (m.t === 'perf') {
      perfWsAdd(m.messages, m.bytes)
    } else {
      handlers.get(m.id)?.(m)
    }
  }
  w.onerror = (e) => console.error('data engine error', e.message)
  worker = w
  send({ t: 'init', perf: perfEnabled })
  return w
}

const send = (m: ToWorker) => engine().postMessage(m)

function call<T>(c: Call): Promise<T> {
  const rid = nextId++
  return new Promise<T>((resolve, reject) => {
    replies.set(rid, { resolve: resolve as (v: unknown) => void, reject })
    send({ t: 'call', rid, ...c } as ToWorker)
  })
}

/** Registers a subscription handler and returns its id and a stop function. */
function open(h: Handler, start: (id: number) => ToWorker): { id: number; stop: Unsubscribe } {
  const id = nextId++
  handlers.set(id, h)
  send(start(id))
  let stopped = false
  return {
    id,
    stop: () => {
      if (stopped) return
      stopped = true
      handlers.delete(id)
      send({ t: 'stop', id })
    },
  }
}

/** History then live candles, with exchange failover; see `exchanges/feed.ts`. */
export function startFeed(symbol: string, tf: Timeframe, h: FeedHandlers): Feed {
  const { id, stop } = open(
    (m) => {
      if (m.t === 'snap') h.onSnapshot(unpackCandles(m.bars), m.exchange, m.refresh)
      else if (m.t === 'candles') for (const c of unpackCandles(m.bars)) h.onCandle(c)
      else if (m.t === 'feedStatus') h.onStatus(m.s)
    },
    (id) => ({ t: 'feed', id, symbol, tf }),
  )
  return {
    stop,
    loadOlder: async (before) => unpackCandles(await call<Float64Array>({ op: 'older', id, before })),
  }
}

export interface PanelHandlers<T> {
  onData: (d: T) => void
  onStatus: (s: PanelStatus) => void
  /** The subscription moved to another exchange; clear what is shown. */
  onReset?: () => void
}

/** Top of book, at most every 250 ms, grouped into `step`-wide price buckets (0 = none). */
export function subscribeOrderBook(
  symbol: string,
  step: number,
  h: PanelHandlers<OrderBook>,
): { stop: Unsubscribe; setStep: (step: number) => void } {
  const { id, stop } = open(
    (m) => {
      if (m.t === 'book') h.onData(unpackBook(m.levels))
      else if (m.t === 'panelStatus') h.onStatus(m.s)
      else if (m.t === 'reset') h.onReset?.()
    },
    (id) => ({ t: 'book', id, symbol, step }),
  )
  return { stop, setStep: (s) => send({ t: 'bookStep', id, step: s }) }
}

/** New trades (oldest first, de-duplicated), batched every 250 ms. */
export function subscribeTrades(symbol: string, h: PanelHandlers<Trade[]>): Unsubscribe {
  return open(
    (m) => {
      if (m.t === 'trades') h.onData(m.trades)
      else if (m.t === 'panelStatus') h.onStatus(m.s)
      else if (m.t === 'reset') h.onReset?.()
    },
    (id) => ({ t: 'trades', id, symbol }),
  ).stop
}

/** Changed tickers, batched every 250 ms. */
export function subscribeTickers(symbols: string[], h: PanelHandlers<Record<string, Ticker>>): Unsubscribe {
  return open(
    (m) => {
      if (m.t === 'tickers') h.onData(m.tickers)
      else if (m.t === 'panelStatus') h.onStatus(m.s)
    },
    (id) => ({ t: 'tickers', id, symbols }),
  ).stop
}

let symbols: Promise<MarketSymbol[]> | null = null
/** USD symbols, popular coins first. */
export function loadSymbols(): Promise<MarketSymbol[]> {
  if (!symbols) {
    symbols = call<MarketSymbol[]>({ op: 'symbols' })
    symbols.catch(() => (symbols = null))
  }
  return symbols
}

/** Warms the candle cache for a likely next symbol. Never throws. */
export function prefetchCandles(symbol: string, tf: Timeframe): Promise<void> {
  return call<void>({ op: 'prefetch', symbol, tf }).catch(() => {})
}

/** Pings every exchange in parallel. */
export function checkExchanges(): Promise<ExchangeHealth> {
  return call<ExchangeHealth>({ op: 'health' })
}

// Dev-only test hooks (replaces the old `window.__sockets` Set, which now lives in the worker).
if (import.meta.env.DEV) {
  ;(window as unknown as { __engine: unknown }).__engine = {
    /** Live worker sockets: [{ url, state }]. */
    sockets: () => call<{ url: string; state: number }[]>({ op: 'sockets' }),
    /** Simulate a drop of sockets whose URL contains `match`; resolves to the count. */
    drop: (match: string) => call<number>({ op: 'drop', match }),
    /** Fail REST and WebSocket URLs containing any pattern (empty array clears). */
    block: (patterns: string[]) => call<null>({ op: 'block', patterns }),
  }
}
