/** Plain-JSON drawing model. Shared with the Phase 5 bridge: keep it serialisable. */
export type DrawingType = 'trend' | 'hline' | 'vline' | 'fib' | 'rect' | 'text'

export interface DrawingPoint {
  /** Unix seconds (UTC). Not tied to any timeframe grid. */
  time: number
  price: number
}

export interface Drawing {
  id: string
  type: DrawingType
  /** trend/fib/rect: 2 points; hline/vline/text: 1 point. */
  points: DrawingPoint[]
  label: string
  color: string
  owner: 'user' | 'claude'
}

export const POINT_COUNT: Record<DrawingType, number> = {
  trend: 2,
  hline: 1,
  vline: 1,
  fib: 2,
  rect: 2,
  text: 1,
}

export const DEFAULT_COLOR: Record<DrawingType, string> = {
  trend: '#4fc3f7',
  hline: '#ffb74d',
  vline: '#b0bec5',
  fib: '#ba68c8',
  rect: '#26a69a',
  text: '#e0e0e0',
}

export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]

export type Tool = 'select' | DrawingType

export function newId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
}

/** Validate untrusted JSON (localStorage, later the bridge). */
export function sanitize(raw: unknown): Drawing | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Partial<Drawing>
  if (!d.type || !(d.type in POINT_COUNT)) return null
  if (!Array.isArray(d.points) || d.points.length !== POINT_COUNT[d.type]) return null
  const points = d.points.map((p) => ({ time: Number(p?.time), price: Number(p?.price) }))
  if (points.some((p) => !Number.isFinite(p.time) || !Number.isFinite(p.price))) return null
  return {
    id: typeof d.id === 'string' && d.id ? d.id : newId(),
    type: d.type,
    points,
    label: typeof d.label === 'string' ? d.label : '',
    color: typeof d.color === 'string' ? d.color : DEFAULT_COLOR[d.type],
    owner: d.owner === 'claude' ? 'claude' : 'user',
  }
}
