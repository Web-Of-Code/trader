/**
 * Data engine: every exchange socket, JSON parse, order-book map, candle build, cache read/write
 * and failover runs here, off the UI thread. The UI thread (`client.ts`) receives compact,
 * pre-throttled messages and only draws.
 */
import { packCandles } from '../exchanges/cache'
import { loadSymbols, prefetchCandles, startFeed, type Feed } from '../exchanges/feed'
import { checkExchanges } from '../exchanges/index'
import { liveSockets, netStats, setBlocked } from '../exchanges/net'
import { subscribeWithFailover } from '../exchanges/panels'
import type { Candle, OrderBook, Ticker, Trade, Unsubscribe } from '../exchanges/types'
import { packBook, type Call, type FromWorker, type ToWorker } from './protocol'

interface WorkerScope {
  postMessage(m: FromWorker, transfer?: Transferable[]): void
  onmessage: ((ev: MessageEvent<ToWorker>) => void) | null
}
const scope = self as unknown as WorkerScope
const post = (m: FromWorker, transfer?: Transferable[]) => scope.postMessage(m, transfer)

/** UI tick for book, trades and tickers (matches the old UI-side throttle). */
const UI_INTERVAL_MS = 250
/** Live candle coalescing window: bursts of trades become one message. */
const CANDLE_FLUSH_MS = 40
/** Trade ids remembered per subscription for de-duplication. */
const SEEN_TRADES = 500

interface FeedSub {
  kind: 'feed'
  feed: Feed
  /** Live candle updates not yet sent, ascending, one entry per bar time. */
  pending: Candle[]
}
interface BookSub {
  kind: 'book'
  stop: Unsubscribe
  read: ((step?: number) => OrderBook) | null
  dirty: boolean
  /** Price grouping bucket width, 0 = none. */
  step: number
}
interface TradesSub {
  kind: 'trades'
  stop: Unsubscribe
  buffer: Trade[]
  seen: Set<string>
}
interface TickersSub {
  kind: 'tickers'
  stop: Unsubscribe
  pending: Record<string, Ticker>
  dirty: boolean
}
type Sub = FeedSub | BookSub | TradesSub | TickersSub

const subs = new Map<number, Sub>()

// ---- Live candles: coalesce per feed, flush every CANDLE_FLUSH_MS. ----
let candleTimer: ReturnType<typeof setTimeout> | undefined
const flushCandles = () => {
  candleTimer = undefined
  for (const [id, s] of subs) {
    if (s.kind !== 'feed' || s.pending.length === 0) continue
    const bars = packCandles(s.pending)
    s.pending = []
    post({ t: 'candles', id, bars }, [bars.buffer])
  }
}
const queueCandle = (s: FeedSub, c: Candle) => {
  const last = s.pending[s.pending.length - 1]
  if (last && last.time === c.time) s.pending[s.pending.length - 1] = c
  else if (!last || c.time > last.time) s.pending.push(c)
  else return
  if (!candleTimer) candleTimer = setTimeout(flushCandles, CANDLE_FLUSH_MS)
}

// ---- Book, trades, tickers: one shared UI tick. ----
setInterval(() => {
  for (const [id, s] of subs) {
    if (s.kind === 'book') {
      if (!s.dirty || !s.read) continue
      s.dirty = false
      const levels = packBook(s.read(s.step))
      post({ t: 'book', id, levels }, [levels.buffer])
    } else if (s.kind === 'trades') {
      if (s.buffer.length === 0) continue
      post({ t: 'trades', id, trades: s.buffer })
      s.buffer = []
    } else if (s.kind === 'tickers') {
      if (!s.dirty) continue
      s.dirty = false
      post({ t: 'tickers', id, tickers: s.pending })
      s.pending = {}
    }
  }
}, UI_INTERVAL_MS)

// ---- Perf: forward WebSocket traffic counts to the UI-thread overlay. ----
let perfTimer: ReturnType<typeof setInterval> | undefined
const startPerf = () => {
  if (perfTimer) return
  let sent = { messages: 0, bytes: 0 }
  perfTimer = setInterval(() => {
    const m = netStats.messages - sent.messages
    const b = netStats.bytes - sent.bytes
    if (m === 0) return
    sent = { ...netStats }
    post({ t: 'perf', messages: m, bytes: b })
  }, 500)
}

async function call(c: Call): Promise<{ value: unknown; transfer?: Transferable[] }> {
  switch (c.op) {
    case 'symbols':
      return { value: await loadSymbols() }
    case 'health':
      return { value: await checkExchanges() }
    case 'prefetch':
      await prefetchCandles(c.symbol, c.tf)
      return { value: null }
    case 'older': {
      const s = subs.get(c.id)
      if (!s || s.kind !== 'feed') return { value: new Float64Array(0) }
      const bars = packCandles(await s.feed.loadOlder(c.before))
      return { value: bars, transfer: [bars.buffer] }
    }
    case 'sockets':
      return { value: [...liveSockets].map((w) => ({ url: w.url, state: w.readyState })) }
    case 'drop': {
      let n = 0
      for (const w of [...liveSockets]) {
        if (!w.url.includes(c.match)) continue
        n++
        // Fire the socket's own close path so the reconnect logic runs, as on a real drop.
        w.onclose?.(new CloseEvent('close'))
      }
      return { value: n }
    }
    case 'block':
      setBlocked(c.patterns)
      return { value: null }
  }
}

function stop(id: number) {
  const s = subs.get(id)
  if (!s) return
  subs.delete(id)
  if (s.kind === 'feed') s.feed.stop()
  else s.stop()
}

scope.onmessage = (ev) => {
  const m = ev.data
  switch (m.t) {
    case 'init':
      if (m.perf) startPerf()
      return
    case 'call': {
      const { t: _t, rid, ...c } = m
      call(c as Call).then(
        ({ value, transfer }) => post({ t: 'reply', rid, ok: true, value }, transfer),
        (e: unknown) => post({ t: 'reply', rid, ok: false, error: e instanceof Error ? e.message : String(e) }),
      )
      return
    }
    case 'stop':
      stop(m.id)
      return
    case 'bookStep': {
      const s = subs.get(m.id)
      if (s?.kind !== 'book') return
      s.step = m.step
      s.dirty = s.read !== null // resend at the new grouping on the next tick
      return
    }
    case 'feed': {
      const { id } = m
      const sub: FeedSub = { kind: 'feed', feed: null as unknown as Feed, pending: [] }
      subs.set(id, sub)
      sub.feed = startFeed(m.symbol, m.tf, {
        onSnapshot: (candles, exchange, refresh) => {
          if (subs.get(id) !== sub) return
          sub.pending = [] // the snapshot supersedes unsent live updates
          const bars = packCandles(candles)
          post({ t: 'snap', id, bars, exchange, refresh }, [bars.buffer])
        },
        onCandle: (c) => {
          if (subs.get(id) === sub) queueCandle(sub, c)
        },
        onStatus: (s) => {
          if (subs.get(id) === sub) post({ t: 'feedStatus', id, s })
        },
      })
      return
    }
    case 'book': {
      const { id } = m
      const sub: BookSub = { kind: 'book', stop: () => {}, read: null, dirty: false, step: m.step }
      subs.set(id, sub)
      sub.stop = subscribeWithFailover(
        (ex, onState) =>
          ex.subscribeOrderBook(
            m.symbol,
            (r) => {
              sub.read = r
              sub.dirty = true
            },
            onState,
          ),
        (s) => post({ t: 'panelStatus', id, s }),
        () => {
          sub.read = null
          sub.dirty = false
          post({ t: 'reset', id })
        },
      )
      return
    }
    case 'trades': {
      const { id } = m
      const sub: TradesSub = { kind: 'trades', stop: () => {}, buffer: [], seen: new Set() }
      subs.set(id, sub)
      sub.stop = subscribeWithFailover(
        (ex, onState) =>
          ex.subscribeTrades(
            m.symbol,
            (t) => {
              if (sub.seen.has(t.id)) return
              sub.seen.add(t.id)
              if (sub.seen.size > SEEN_TRADES) sub.seen.delete(sub.seen.values().next().value as string)
              sub.buffer.push(t)
            },
            onState,
          ),
        (s) => post({ t: 'panelStatus', id, s }),
        () => {
          sub.seen.clear()
          sub.buffer = []
          post({ t: 'reset', id })
        },
      )
      return
    }
    case 'tickers': {
      const { id } = m
      const sub: TickersSub = { kind: 'tickers', stop: () => {}, pending: {}, dirty: false }
      subs.set(id, sub)
      sub.stop = subscribeWithFailover(
        (ex, onState) =>
          ex.subscribeTickers(
            m.symbols,
            (sym, t) => {
              sub.pending[sym] = t
              sub.dirty = true
            },
            onState,
          ),
        (s) => post({ t: 'panelStatus', id, s }),
      )
      return
    }
  }
}
