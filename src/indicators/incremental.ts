/**
 * Incremental indicators. `run(closes, 0)` does a full compute (same maths as calc.ts);
 * `run(closes, from)` recomputes only indices from..end, reusing earlier values as state.
 * A live tick changes only the last bar, so each tick costs O(period) instead of O(history).
 */
import { bollinger, ema, macd, rsi, sma, type Series } from './calc'

export interface IncCalc {
  /** Output arrays by key, aligned with closes. */
  out: Record<string, Series>
  run: (closes: number[], from: number) => void
}

/** Grows or shrinks an array to length n (new slots null). */
function fit(a: Series, n: number) {
  if (a.length > n) a.length = n
  while (a.length < n) a.push(null)
}

function windowMean(c: number[], i: number, p: number) {
  let s = 0
  for (let j = i - p + 1; j <= i; j++) s += c[j]
  return s / p
}

/** One EMA step on `src` into `dst` at index i, seeded with the SMA of the first `p` non-null values starting at `start`. */
function emaStep(src: Series, dst: Series, i: number, p: number, start: number) {
  const k = 2 / (p + 1)
  if (start < 0 || i < start + p - 1) dst[i] = null
  else if (i === start + p - 1) {
    let s = 0
    for (let j = start; j <= i; j++) s += src[j] as number
    dst[i] = s / p
  } else dst[i] = (src[i] as number) * k + (dst[i - 1] as number) * (1 - k)
}

export function smaCalc(p: number): IncCalc {
  const out = { v: [] as Series }
  return {
    out,
    run(c, from) {
      if (from <= 0 || p < 1) {
        out.v = sma(c, p)
        return
      }
      fit(out.v, c.length)
      for (let i = from; i < c.length; i++) out.v[i] = i >= p - 1 ? windowMean(c, i, p) : null
    },
  }
}

export function emaCalc(p: number): IncCalc {
  const out = { v: [] as Series }
  return {
    out,
    run(c, from) {
      if (from <= 0 || p < 1) {
        out.v = ema(c, p)
        return
      }
      fit(out.v, c.length)
      for (let i = from; i < c.length; i++) emaStep(c, out.v, i, p, 0)
    },
  }
}

export function bbCalc(p: number, mult: number): IncCalc {
  const out = { upper: [] as Series, mid: [] as Series, lower: [] as Series }
  return {
    out,
    run(c, from) {
      if (from <= 0 || p < 1) {
        const b = bollinger(c, p, mult)
        out.upper = b.upper
        out.mid = b.mid
        out.lower = b.lower
        return
      }
      for (const a of [out.upper, out.mid, out.lower]) fit(a, c.length)
      for (let i = from; i < c.length; i++) {
        if (i < p - 1) {
          out.upper[i] = out.mid[i] = out.lower[i] = null
          continue
        }
        const m = windowMean(c, i, p)
        let sq = 0
        for (let j = i - p + 1; j <= i; j++) sq += (c[j] - m) ** 2
        const sd = Math.sqrt(sq / p)
        out.mid[i] = m
        out.upper[i] = m + mult * sd
        out.lower[i] = m - mult * sd
      }
    },
  }
}

export function rsiCalc(p: number): IncCalc {
  const out = { v: [] as Series }
  // Wilder averages per index, kept as state for the next step.
  const gain: number[] = []
  const loss: number[] = []
  const val = (g: number, l: number) => (l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l))
  return {
    out,
    run(c, from) {
      if (p < 1) {
        out.v = rsi(c, p)
        return
      }
      const start = Math.max(0, from)
      fit(out.v, c.length)
      gain.length = loss.length = Math.min(gain.length, start)
      for (let i = start; i < c.length; i++) {
        if (i < p) {
          out.v[i] = null
          gain[i] = loss[i] = 0
        } else if (i === p) {
          let g = 0
          let l = 0
          for (let j = 1; j <= p; j++) {
            const d = c[j] - c[j - 1]
            if (d >= 0) g += d
            else l -= d
          }
          gain[i] = g / p
          loss[i] = l / p
          out.v[i] = val(gain[i], loss[i])
        } else {
          const d = c[i] - c[i - 1]
          gain[i] = (gain[i - 1] * (p - 1) + (d > 0 ? d : 0)) / p
          loss[i] = (loss[i - 1] * (p - 1) + (d < 0 ? -d : 0)) / p
          out.v[i] = val(gain[i], loss[i])
        }
      }
    },
  }
}

export function macdCalc(fast: number, slow: number, signal: number): IncCalc {
  const out = { line: [] as Series, signal: [] as Series, hist: [] as Series }
  const f: Series = []
  const s: Series = []
  return {
    out,
    run(c, from) {
      if (from <= 0 || fast < 1 || slow < 1 || signal < 1) {
        const m = macd(c, fast, slow, signal)
        out.line = m.line
        out.signal = m.signal
        out.hist = m.hist
        // Rebuild the EMA state so later incremental steps continue from here.
        const fe = ema(c, fast)
        const se = ema(c, slow)
        f.length = s.length = 0
        f.push(...fe)
        s.push(...se)
        return
      }
      for (const a of [out.line, out.signal, out.hist, f, s]) fit(a, c.length)
      const first = Math.max(fast, slow) - 1 // first index where both EMAs exist
      for (let i = from; i < c.length; i++) {
        emaStep(c, f, i, fast, 0)
        emaStep(c, s, i, slow, 0)
        out.line[i] = f[i] !== null && s[i] !== null ? (f[i] as number) - (s[i] as number) : null
        emaStep(out.line, out.signal, i, signal, c.length > first ? first : -1)
        out.hist[i] = out.line[i] !== null && out.signal[i] !== null ? (out.line[i] as number) - (out.signal[i] as number) : null
      }
    },
  }
}
