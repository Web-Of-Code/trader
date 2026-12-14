import type { IChartApi, ISeriesApi, Logical } from 'lightweight-charts'
import type { Candle } from '../exchanges'
import { FIB_LEVELS, type Drawing, type DrawingPoint } from './types'

export interface Ctx {
  chart: IChartApi
  series: ISeriesApi<'Candlestick'>
  getData: () => Candle[]
  /** Seconds per bar of the current timeframe (used to extrapolate past the data ends). */
  barSec: () => number
}

/** Time (unix s) -> fractional bar index. Interpolates between bars, extrapolates beyond the ends. */
export function timeToIndex(data: Candle[], t: number, barSec: number): number | null {
  const n = data.length
  if (n === 0) return null
  if (t <= data[0].time) return (t - data[0].time) / barSec
  if (t >= data[n - 1].time) return n - 1 + (t - data[n - 1].time) / barSec
  let lo = 0
  let hi = n - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (data[mid].time <= t) lo = mid
    else hi = mid
  }
  return lo + (t - data[lo].time) / (data[hi].time - data[lo].time)
}

/** Inverse of timeToIndex. */
export function indexToTime(data: Candle[], idx: number, barSec: number): number | null {
  const n = data.length
  if (n === 0) return null
  if (idx <= 0) return data[0].time + idx * barSec
  if (idx >= n - 1) return data[n - 1].time + (idx - (n - 1)) * barSec
  const lo = Math.floor(idx)
  return data[lo].time + (idx - lo) * (data[lo + 1].time - data[lo].time)
}

export function timeToX(c: Ctx, t: number): number | null {
  const idx = timeToIndex(c.getData(), t, c.barSec())
  if (idx === null) return null
  // logicalToCoordinate misbehaves for fractional indices (returns 0), so interpolate between integers.
  const ts = c.chart.timeScale()
  const base = Math.round(idx)
  const x0 = ts.logicalToCoordinate(base as Logical)
  const x1 = ts.logicalToCoordinate((base + 1) as Logical)
  if (x0 === null || x1 === null) return null
  return (x0 as number) + (idx - base) * ((x1 as number) - (x0 as number))
}

export function xToTime(c: Ctx, x: number): number | null {
  const idx = c.chart.timeScale().coordinateToLogical(x)
  if (idx === null) return null
  const t = indexToTime(c.getData(), idx as number, c.barSec())
  return t === null ? null : Math.round(t)
}

export function priceToY(c: Ctx, p: number): number | null {
  const y = c.series.priceToCoordinate(p)
  return y === null ? null : (y as number)
}

export function yToPrice(c: Ctx, y: number): number | null {
  const p = c.series.coordinateToPrice(y)
  return p === null ? null : (p as number)
}

export interface Pt {
  x: number
  y: number
}

export function toScreen(c: Ctx, p: DrawingPoint): Pt | null {
  const x = timeToX(c, p.time)
  const y = priceToY(c, p.price)
  return x === null || y === null ? null : { x, y }
}

/** Price text with decimals suited to its magnitude. */
export function fmtPrice(p: number): string {
  const dp = p >= 1000 ? 2 : p >= 1 ? 4 : p >= 0.01 ? 5 : 8
  return p.toLocaleString(undefined, { minimumFractionDigits: dp > 4 ? 0 : dp, maximumFractionDigits: dp })
}

export function fibPrice(d: Drawing, level: number): number {
  const [a, b] = d.points
  return b.price + (a.price - b.price) * level
}

/** Screen geometry for a drawing, shared by rendering and hit-testing. */
export interface Shape {
  pts: Pt[]
  /** Segments used for hit-testing (screen px). */
  segs: [Pt, Pt][]
  /** Rectangle for area hit-testing (rect, text). */
  box?: { x1: number; y1: number; x2: number; y2: number }
}

export const TEXT_FONT = '12px -apple-system, "Segoe UI", sans-serif'

export function shapeOf(c: Ctx, d: Drawing, width: number, textW = 0): Shape | null {
  const pts: Pt[] = []
  for (const p of d.points) {
    const s = toScreen(c, p)
    if (!s) return null
    pts.push(s)
  }
  switch (d.type) {
    case 'trend':
      return { pts, segs: [[pts[0], pts[1]]] }
    case 'hline':
      return { pts, segs: [[{ x: -1e5, y: pts[0].y }, { x: 1e5, y: pts[0].y }]] }
    case 'vline':
      return { pts, segs: [[{ x: pts[0].x, y: -1e5 }, { x: pts[0].x, y: 1e5 }]] }
    case 'rect': {
      const x1 = Math.min(pts[0].x, pts[1].x)
      const x2 = Math.max(pts[0].x, pts[1].x)
      const y1 = Math.min(pts[0].y, pts[1].y)
      const y2 = Math.max(pts[0].y, pts[1].y)
      return { pts, segs: [], box: { x1, y1, x2, y2 } }
    }
    case 'fib': {
      const x1 = Math.min(pts[0].x, pts[1].x)
      const x2 = Math.max(pts[0].x, pts[1].x)
      const segs: [Pt, Pt][] = [[pts[0], pts[1]]]
      for (const lv of FIB_LEVELS) {
        const y = priceToY(c, fibPrice(d, lv))
        if (y !== null) segs.push([{ x: x1, y }, { x: x2, y }])
      }
      void width
      return { pts, segs }
    }
    case 'text': {
      const w = textW || 60
      return { pts, segs: [], box: { x1: pts[0].x - 4, y1: pts[0].y - 10, x2: pts[0].x + w + 4, y2: pts[0].y + 10 } }
    }
  }
}

export function distToSeg(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len2 = dx * dx + dy * dy
  let t = len2 === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

const HIT = 6

/** Pixel hit test of the drawing body (not handles). */
export function hitBody(s: Shape, d: Drawing, p: Pt): boolean {
  for (const [a, b] of s.segs) if (distToSeg(p, a, b) <= HIT) return true
  if (s.box) {
    const { x1, y1, x2, y2 } = s.box
    if (d.type === 'text') return p.x >= x1 && p.x <= x2 && p.y >= y1 && p.y <= y2
    // Rectangle zone: selectable by edge or interior.
    return p.x >= x1 - HIT && p.x <= x2 + HIT && p.y >= y1 - HIT && p.y <= y2 + HIT
  }
  return false
}

/** Index of the handle under the cursor, or -1. Only multi-point shapes have handles. */
export function hitHandle(s: Shape, d: Drawing, p: Pt): number {
  if (d.points.length < 2) return -1
  for (let i = 0; i < s.pts.length; i++) if (Math.hypot(p.x - s.pts[i].x, p.y - s.pts[i].y) <= 9) return i
  return -1
}
