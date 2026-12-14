import { cacheKey, readCandles, writeCandles } from './cache'
import { exchanges } from './index'
import type { Candle, ConnectionState, ExchangeAdapter, MarketSymbol, Timeframe, Unsubscribe } from './types'

export interface FeedStatus {
  state: ConnectionState
  exchange: ExchangeAdapter['id'] | null
  /** True when running on a fallback exchange rather than the primary. */
  fallback: boolean
  error?: string
}

export interface FeedHandlers {
  /**
   * Full history replacement, ascending. `refresh` is true when it updates a snapshot already shown
   * from the cache (same series plus the gap), so the chart should keep the user's view.
   */
  onSnapshot: (candles: Candle[], exchange: ExchangeAdapter['id'], refresh: boolean) => void
  onCandle: (c: Candle) => void
  onStatus: (s: FeedStatus) => void
}

export interface Feed {
  stop: () => void
  /** Older candles before `before`; empty array means no more history. */
  loadOlder: (before: number) => Promise<Candle[]>
}

const INITIAL_CANDLES = 600
const OLDER_PAGE = 300
/** Consecutive failed reconnects on one exchange before switching to the next. */
const FAILOVER_AFTER = 4
const RETRY_BASE_MS = 2000
const RETRY_MAX_MS = 30000
/** Bars kept in the IndexedDB cache per exchange/symbol/timeframe. */
const MAX_CACHED = 1500
const CACHE_SAVE_MS = 60000
const TF_SEC: Record<Timeframe, number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1D': 86400 }

/** Cached bars followed by fresh ones; fresh bars replace any cached bar at or after their start. */
function mergeBars(cached: Candle[], fresh: Candle[]): Candle[] {
  if (fresh.length === 0) return cached
  const cut = fresh[0].time
  const keep = cached.filter((c) => c.time < cut)
  return [...keep, ...fresh].slice(-MAX_CACHED)
}

/**
 * Loads history then streams live candles, trying exchanges in order (Coinbase first, Kraken fallback).
 * One Feed owns exactly one live subscription; stop() tears it down, so switching is leak free.
 */
export function startFeed(symbol: string, tf: Timeframe, h: FeedHandlers): Feed {
  let stopped = false
  let unsubscribe: Unsubscribe | null = null
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let active: ExchangeAdapter | null = null
  let round = 0
  /** Feed's own copy of the live series, saved to the cache periodically and on stop. */
  let bars: Candle[] = []
  let barsKey = ''
  let dirty = false
  const save = () => {
    if (!dirty || !barsKey || bars.length === 0) return
    dirty = false
    void writeCandles(barsKey, bars.slice(-MAX_CACHED))
  }
  const saveTimer = setInterval(save, CACHE_SAVE_MS)
  const onCandle = (c: Candle) => {
    const last = bars[bars.length - 1]
    if (last && c.time === last.time) bars[bars.length - 1] = c
    else if (!last || c.time > last.time) bars.push(c)
    else return h.onCandle(c)
    dirty = true
    h.onCandle(c)
  }

  const status = (state: ConnectionState, ex: ExchangeAdapter | null, error?: string) => {
    if (stopped) return
    h.onStatus({ state, exchange: ex?.id ?? null, fallback: !!ex && ex !== exchanges[0], error })
  }

  const teardownSub = () => {
    unsubscribe?.()
    unsubscribe = null
  }

  /** Try exchanges starting at `startIdx`; returns once one is live or all failed. */
  const run = async (startIdx: number) => {
    const myRound = ++round
    teardownSub()
    let lastError = 'no exchange available'
    for (let k = 0; k < exchanges.length; k++) {
      const ex = exchanges[(startIdx + k) % exchanges.length]
      if (stopped || myRound !== round) return
      status('connecting', ex)
      try {
        const key = cacheKey(ex.id, symbol, tf)
        const cached = await readCandles(key)
        if (stopped || myRound !== round) return
        const sec = TF_SEC[tf]
        const now = Date.now() / 1000
        const lastCached = cached?.[cached.length - 1]
        let candles: Candle[]
        let fromCache = false
        if (cached && lastCached && now - lastCached.time < INITIAL_CANDLES * sec) {
          // Paint the cached series now, then fetch only the bars since the last visit.
          fromCache = true
          h.onSnapshot([...cached], ex.id, false)
          const gap = Math.ceil((now - lastCached.time) / sec) + 2
          const fresh = await ex.getCandles(symbol, tf, { limit: gap })
          if (stopped || myRound !== round) return
          if (fresh.length === 0) throw new Error(`${ex.name} returned no candles for ${symbol}`)
          candles = mergeBars(cached, fresh)
        } else {
          candles = await ex.getCandles(symbol, tf, { limit: INITIAL_CANDLES })
          if (stopped || myRound !== round) return
          if (candles.length === 0) throw new Error(`${ex.name} returned no candles for ${symbol}`)
        }
        active = ex
        bars = [...candles]
        barsKey = key
        dirty = true
        save()
        h.onSnapshot(candles, ex.id, fromCache)
        let failures = 0
        unsubscribe = ex.subscribeCandles(symbol, tf, onCandle, (s) => {
          if (stopped || myRound !== round) return
          if (s === 'open') failures = 0
          if (s === 'reconnecting') failures += 1
          status(s, ex)
          if (failures >= FAILOVER_AFTER && exchanges.length > 1) {
            // Defer so we don't tear down the subscription from inside its own callback.
            queueMicrotask(() => {
              if (!stopped && myRound === round) void run(exchanges.indexOf(ex) + 1)
            })
          }
        })
        return
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
      }
    }
    // Every exchange failed: report and retry with backoff.
    status('reconnecting', null, lastError)
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempt++, 4))
    retryTimer = setTimeout(() => void run(0), delay)
  }
  let attempt = 0

  void run(0)

  return {
    stop: () => {
      save()
      clearInterval(saveTimer)
      stopped = true
      round++
      clearTimeout(retryTimer)
      teardownSub()
    },
    loadOlder: async (before) => {
      const ex = active ?? exchanges[0]
      return ex.getCandles(symbol, tf, { before, limit: OLDER_PAGE })
    },
  }
}

let symbolCache: MarketSymbol[] | null = null

/** USD symbols from the first exchange that answers, with popular coins first. */
export async function loadSymbols(): Promise<MarketSymbol[]> {
  if (symbolCache) return symbolCache
  for (const ex of exchanges) {
    try {
      const list = await ex.getSymbols()
      if (list.length) {
        const popular = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'DOT']
        const rank = (s: MarketSymbol) => {
          const i = popular.indexOf(s.base)
          return i === -1 ? popular.length : i
        }
        symbolCache = [...list].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
        return symbolCache
      }
    } catch {
      /* try the next exchange */
    }
  }
  throw new Error('Could not load symbols from any exchange')
}

const prefetched = new Map<string, number>()
const PREFETCH_TTL_MS = 60000

/**
 * Warms the candle cache for a symbol the user is likely to open (watchlist hover), on the primary
 * exchange. Fetches only the gap when the cache already has recent bars. Never throws.
 */
export async function prefetchCandles(symbol: string, tf: Timeframe): Promise<void> {
  const ex = exchanges[0]
  const key = cacheKey(ex.id, symbol, tf)
  const last = prefetched.get(key)
  if (last && Date.now() - last < PREFETCH_TTL_MS) return
  prefetched.set(key, Date.now())
  try {
    const sec = TF_SEC[tf]
    const cached = await readCandles(key)
    const lastBar = cached?.[cached.length - 1]
    const now = Date.now() / 1000
    if (cached && lastBar && now - lastBar.time < 2 * sec) return
    const usable = cached && lastBar && now - lastBar.time < INITIAL_CANDLES * sec
    const limit = usable ? Math.ceil((now - lastBar.time) / sec) + 2 : INITIAL_CANDLES
    const fresh = await ex.getCandles(symbol, tf, { limit })
    if (fresh.length) await writeCandles(key, usable ? mergeBars(cached, fresh) : fresh.slice(-MAX_CACHED))
  } catch {
    prefetched.delete(key) // allow a retry on the next hover
  }
}
