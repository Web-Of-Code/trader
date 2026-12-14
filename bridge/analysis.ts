import { bollinger, ema, macd, rsi, sma, type Series } from '../src/indicators/calc.ts'

export interface Candle {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface Swing {
  type: 'high' | 'low'
  time: number
  price: number
  index: number
}

/** Fractal pivots: a high (low) that is the strictest max (min) of `window` bars each side. */
export function findSwings(candles: Candle[], window = 5): Swing[] {
  const out: Swing[] = []
  for (let i = window; i < candles.length - window; i++) {
    let hi = true
    let lo = true
    for (let j = 1; j <= window; j++) {
      if (candles[i].high <= candles[i - j].high || candles[i].high < candles[i + j].high) hi = false
      if (candles[i].low >= candles[i - j].low || candles[i].low > candles[i + j].low) lo = false
      if (!hi && !lo) break
    }
    if (hi) out.push({ type: 'high', time: candles[i].time, price: candles[i].high, index: i })
    if (lo) out.push({ type: 'low', time: candles[i].time, price: candles[i].low, index: i })
  }
  return out
}

export interface Level {
  price: number
  low: number
  high: number
  touches: number
  kind: 'support' | 'resistance'
  firstTime: number
  lastTime: number
}

/** Cluster swing prices within `tolerancePct` of each other; more touches = stronger level. */
export function findLevels(candles: Candle[], opts: { window?: number; tolerancePct?: number; minTouches?: number; max?: number } = {}): Level[] {
  const { window = 5, tolerancePct = 0.4, minTouches = 2, max = 8 } = opts
  if (candles.length === 0) return []
  const lastClose = candles[candles.length - 1].close
  const swings = findSwings(candles, window).sort((a, b) => a.price - b.price)
  const clusters: Swing[][] = []
  for (const s of swings) {
    const c = clusters[clusters.length - 1]
    const base = c ? c[0].price : 0
    if (c && (s.price - base) / base <= tolerancePct / 100) c.push(s)
    else clusters.push([s])
  }
  return clusters
    .filter((c) => c.length >= minTouches)
    .map((c) => {
      const price = c.reduce((a, s) => a + s.price, 0) / c.length
      return {
        price,
        low: c[0].price,
        high: c[c.length - 1].price,
        touches: c.length,
        kind: price < lastClose ? ('support' as const) : ('resistance' as const),
        firstTime: Math.min(...c.map((s) => s.time)),
        lastTime: Math.max(...c.map((s) => s.time)),
      }
    })
    .sort((a, b) => b.touches - a.touches || b.lastTime - a.lastTime)
    .slice(0, max)
}

export interface IndicatorRequest {
  name: 'sma' | 'ema' | 'rsi' | 'bollinger' | 'macd'
  period?: number
  mult?: number
  fast?: number
  slow?: number
  signal?: number
}

/** Latest values (plus the last `tail` points) of an indicator computed over the supplied closes. */
export function indicator(candles: Candle[], req: IndicatorRequest, tail = 5) {
  const closes = candles.map((c) => c.close)
  const times = candles.map((c) => c.time)
  const cut = (s: Series) => s.slice(-tail).map((v, i, a) => ({ time: times[times.length - a.length + i], value: v === null ? null : +v.toFixed(6) }))
  switch (req.name) {
    case 'sma':
      return { sma: cut(sma(closes, req.period ?? 20)) }
    case 'ema':
      return { ema: cut(ema(closes, req.period ?? 21)) }
    case 'rsi':
      return { rsi: cut(rsi(closes, req.period ?? 14)) }
    case 'bollinger': {
      const b = bollinger(closes, req.period ?? 20, req.mult ?? 2)
      return { upper: cut(b.upper), mid: cut(b.mid), lower: cut(b.lower) }
    }
    case 'macd': {
      const m = macd(closes, req.fast ?? 12, req.slow ?? 26, req.signal ?? 9)
      return { line: cut(m.line), signal: cut(m.signal), hist: cut(m.hist) }
    }
  }
}
