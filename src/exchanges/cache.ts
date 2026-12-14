/**
 * IndexedDB candle cache: the latest bars per exchange/symbol/timeframe, so a symbol switch or app
 * start paints at once and only the gap since the last visit is fetched. Candles are stored packed
 * in a Float64Array (6 numbers per bar), which clones far faster than an array of objects.
 * Every call fails soft: no IndexedDB, a blocked DB or a corrupt record just means a cache miss.
 */
import type { Candle } from './types'

const DB = 'trader-cache'
const STORE = 'candles'
const FIELDS = 6

let dbPromise: Promise<IDBDatabase | null> | null = null

function db(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

/** Candles as a flat Float64Array: time, open, high, low, close, volume per bar. */
export function packCandles(candles: Candle[]): Float64Array {
  const a = new Float64Array(candles.length * FIELDS)
  for (let i = 0, j = 0; i < candles.length; i++, j += FIELDS) {
    const c = candles[i]
    a[j] = c.time
    a[j + 1] = c.open
    a[j + 2] = c.high
    a[j + 3] = c.low
    a[j + 4] = c.close
    a[j + 5] = c.volume
  }
  return a
}

export function unpackCandles(a: Float64Array): Candle[] {
  const out: Candle[] = new Array(Math.floor(a.length / FIELDS))
  for (let i = 0, j = 0; i < out.length; i++, j += FIELDS) {
    out[i] = { time: a[j], open: a[j + 1], high: a[j + 2], low: a[j + 3], close: a[j + 4], volume: a[j + 5] }
  }
  return out
}

export const cacheKey = (exchange: string, symbol: string, tf: string) => `${exchange}:${symbol}:${tf}`

export async function readCandles(key: string): Promise<Candle[] | null> {
  const d = await db()
  if (!d) return null
  return new Promise((resolve) => {
    try {
      const req = d.transaction(STORE, 'readonly').objectStore(STORE).get(key)
      req.onsuccess = () => {
        const a = req.result as Float64Array | undefined
        if (!(a instanceof Float64Array) || a.length % FIELDS !== 0) return resolve(null)
        resolve(unpackCandles(a))
      }
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function writeCandles(key: string, candles: Candle[]): Promise<void> {
  const d = await db()
  if (!d || candles.length === 0) return
  const a = packCandles(candles)
  try {
    d.transaction(STORE, 'readwrite').objectStore(STORE).put(a, key)
  } catch {
    /* quota or closed DB: skip */
  }
}
