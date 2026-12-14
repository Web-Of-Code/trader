import { hitBody, hitHandle, shapeOf, toScreen, xToTime, yToPrice, type Ctx, type Pt } from './coords'
import type { DrawingsPrimitive } from './primitive'
import type { DrawingStore } from './store'
import { DEFAULT_COLOR, newId, POINT_COUNT, type Drawing, type DrawingPoint, type Tool } from './types'

export interface InteractionOpts {
  ctx: Ctx
  container: HTMLElement
  store: DrawingStore
  primitive: DrawingsPrimitive
  getTool: () => Tool
  setTool: (t: Tool) => void
  onEditText: (id: string) => void
}

interface Drag {
  id: string
  /** -1 = move whole drawing, otherwise index of the handle being dragged. */
  handle: number
  start: Pt
  startPts: Pt[]
  checkpointed: boolean
}

const DRAG_THRESHOLD = 2
const PLACE_DRAG = 6

/** Wires mouse input on the chart container to the drawing store. Returns a detach function. */
export function attachInteraction(o: InteractionOpts): () => void {
  const { ctx, container, store, primitive } = o
  let drag: Drag | null = null
  /** Set when the first point of a 2-point drawing was placed by mousedown. */
  let placeDown: Pt | null = null

  const pos = (e: MouseEvent): Pt => {
    const r = container.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const inPane = (p: Pt) =>
    p.x >= 0 && p.y >= 0 && p.x < ctx.chart.timeScale().width() && p.y < (ctx.chart.panes()[0]?.getHeight() ?? 0)

  const toPoint = (p: Pt): DrawingPoint | null => {
    const time = xToTime(ctx, p.x)
    const price = yToPrice(ctx, p.y)
    return time === null || price === null ? null : { time, price }
  }

  const shape = (d: Drawing) => shapeOf(ctx, d, ctx.chart.timeScale().width(), primitive.textWidths.get(d.id) ?? 0)

  /** Topmost drawing under the cursor; a selected drawing's handles win. */
  const pick = (p: Pt): { id: string; handle: number } | null => {
    const sel = store.selectedId ? store.get(store.selectedId) : undefined
    if (sel) {
      const s = shape(sel)
      if (s) {
        const h = hitHandle(s, sel, p)
        if (h >= 0) return { id: sel.id, handle: h }
      }
    }
    const list = store.drawings
    for (let i = list.length - 1; i >= 0; i--) {
      const d = list[i]
      const s = shape(d)
      if (s && hitBody(s, d, p)) return { id: d.id, handle: -1 }
    }
    return null
  }

  const makeDraft = (tool: Exclude<Tool, 'select'>, pt: DrawingPoint): Drawing => ({
    id: newId(),
    type: tool,
    points: Array.from({ length: POINT_COUNT[tool] }, () => ({ ...pt })),
    label: '',
    color: DEFAULT_COLOR[tool],
    owner: 'user',
  })

  const finishDraft = () => {
    const d = store.draft
    store.setDraft(null)
    placeDown = null
    if (d) {
      const [a, b] = d.points
      const s = shape(d)
      const tiny = s && s.pts.length === 2 && Math.hypot(s.pts[0].x - s.pts[1].x, s.pts[0].y - s.pts[1].y) < 3
      if (!tiny && !(a.time === b.time && a.price === b.price)) store.add(d)
    }
    o.setTool('select')
  }

  /** Decides whether this press belongs to us (and must not reach the chart's pan handler). */
  const claims = (e: MouseEvent): boolean => {
    if (e.button !== 0) return false
    const p = pos(e)
    if (!inPane(p)) return false
    if (o.getTool() !== 'select' || store.draft) return true
    return pick(p) !== null
  }

  const onPointerDown = (e: PointerEvent) => {
    if (claims(e)) e.stopPropagation()
  }

  const onMouseDown = (e: MouseEvent) => {
    if (!claims(e)) {
      if (e.button === 0 && o.getTool() === 'select' && inPane(pos(e))) store.select(null)
      return
    }
    e.stopPropagation()
    e.preventDefault()
    const p = pos(e)
    const tool = o.getTool()
    if (store.draft) {
      const pt = toPoint(p)
      if (pt) {
        store.draft = { ...store.draft, points: [store.draft.points[0], pt] }
        finishDraft()
      }
      return
    }
    if (tool !== 'select') {
      const pt = toPoint(p)
      if (!pt) return
      const d = makeDraft(tool, pt)
      if (POINT_COUNT[tool] === 1) {
        if (tool === 'text') d.label = 'Text'
        store.add(d)
        o.setTool('select')
        if (tool === 'text') o.onEditText(d.id)
      } else {
        placeDown = p
        store.setDraft(d)
      }
      return
    }
    const hit = pick(p)
    if (!hit) return
    const d = store.get(hit.id)!
    store.select(hit.id)
    drag = {
      id: hit.id,
      handle: hit.handle,
      start: p,
      startPts: d.points.map((pt) => toScreen(ctx, pt) ?? { x: 0, y: 0 }),
      checkpointed: false,
    }
  }

  const onMouseMove = (e: MouseEvent) => {
    const p = pos(e)
    if (store.draft) {
      const pt = toPoint(p)
      if (pt) store.setDraft({ ...store.draft, points: [store.draft.points[0], pt] })
      return
    }
    if (drag) {
      const dx = p.x - drag.start.x
      const dy = p.y - drag.start.y
      if (!drag.checkpointed) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
        store.checkpoint()
        drag.checkpointed = true
      }
      const d = store.get(drag.id)
      if (!d) return
      const pts = d.points.map((old, i) => {
        if (drag!.handle >= 0 && drag!.handle !== i) return old
        const s = drag!.startPts[i]
        let nx = s.x + dx
        let ny = s.y + dy
        if (d.type === 'hline') nx = s.x
        if (d.type === 'vline') ny = s.y
        const np = toPoint({ x: nx, y: ny })
        if (!np) return old
        if (d.type === 'hline') return { time: old.time, price: np.price }
        if (d.type === 'vline') return { time: np.time, price: old.price }
        return np
      })
      store.patch(drag.id, (x) => ({ ...x, points: pts }))
      return
    }
    // Hover feedback.
    const tool = o.getTool()
    const c = container.classList
    c.toggle('cursor-draw', tool !== 'select')
    const over = tool === 'select' && inPane(p) ? pick(p) : null
    c.toggle('cursor-grab-drawing', over !== null && over.handle < 0)
    c.toggle('cursor-handle', over !== null && over.handle >= 0)
  }

  const onMouseUp = (e: MouseEvent) => {
    drag = null
    if (store.draft && placeDown) {
      const p = pos(e)
      if (Math.hypot(p.x - placeDown.x, p.y - placeDown.y) > PLACE_DRAG) {
        const pt = toPoint(p)
        if (pt) {
          store.draft = { ...store.draft, points: [store.draft.points[0], pt] }
          finishDraft()
          return
        }
      }
      placeDown = null // plain click: wait for the second click
    }
  }

  const onDblClick = (e: MouseEvent) => {
    const hit = pick(pos(e))
    const d = hit && store.get(hit.id)
    if (d && d.type === 'text') o.onEditText(d.id)
  }

  container.addEventListener('pointerdown', onPointerDown, true)
  container.addEventListener('mousedown', onMouseDown, true)
  container.addEventListener('dblclick', onDblClick, true)
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', onMouseUp)
  return () => {
    container.removeEventListener('pointerdown', onPointerDown, true)
    container.removeEventListener('mousedown', onMouseDown, true)
    container.removeEventListener('dblclick', onDblClick, true)
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('mouseup', onMouseUp)
    container.classList.remove('cursor-draw', 'cursor-grab-drawing', 'cursor-handle')
  }
}
