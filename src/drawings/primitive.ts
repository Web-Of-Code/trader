import type { ISeriesPrimitive, SeriesAttachedParameter, Time, IPrimitivePaneView, IPrimitivePaneRenderer } from 'lightweight-charts'
import { fibPrice, fmtPrice, priceToY, shapeOf, TEXT_FONT, type Ctx } from './coords'
import type { DrawingStore } from './store'
import { FIB_LEVELS, type Drawing } from './types'

interface Scope {
  context: CanvasRenderingContext2D
  mediaSize: { width: number; height: number }
}
interface Target {
  useMediaCoordinateSpace: <T>(f: (s: Scope) => T) => T
}

/** Alpha-blended hex colour. */
function rgba(hex: string, a: number) {
  const h = hex.replace('#', '')
  const n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h, 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
}

/** Draws every drawing of a DrawingStore on top of the candle pane. */
export class DrawingsPrimitive implements ISeriesPrimitive<Time> {
  private requestUpdate: (() => void) | null = null
  /** Measured text widths, so hit-testing matches what is drawn. */
  textWidths = new Map<string, number>()

  private ctx: Ctx
  private store: DrawingStore
  /** Claude layer: dashed strokes and a "Claude" tag; can be hidden. */
  private claude: boolean
  private tagRects: { x: number; y: number; w: number }[] = []
  visible = true

  constructor(ctx: Ctx, store: DrawingStore, claude = false) {
    this.ctx = ctx
    this.store = store
    this.claude = claude
  }

  attached(p: SeriesAttachedParameter<Time>) {
    this.requestUpdate = p.requestUpdate
  }
  detached() {
    this.requestUpdate = null
  }
  update() {
    this.requestUpdate?.()
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [{ zOrder: () => 'top', renderer: () => this.renderer() }]
  }

  private renderer(): IPrimitivePaneRenderer {
    return {
      draw: (target: Target) => {
        target.useMediaCoordinateSpace(({ context: g, mediaSize }) => {
          if (!this.visible) return
          this.tagRects = []
          const list: Drawing[] = this.store.draft ? [...this.store.drawings, this.store.draft] : this.store.drawings
          for (const d of list) this.drawOne(g, d, mediaSize.width, d.id === this.store.selectedId)
        })
      },
    }
  }

  private drawOne(g: CanvasRenderingContext2D, d: Drawing, width: number, selected: boolean) {
    g.save()
    g.font = TEXT_FONT
    const tw = d.type === 'text' ? g.measureText(d.label || 'Text').width : 0
    if (d.type === 'text') this.textWidths.set(d.id, tw)
    const s = shapeOf(this.ctx, d, width, tw)
    if (!s) {
      g.restore()
      return
    }
    g.strokeStyle = d.color
    g.fillStyle = d.color
    g.lineWidth = selected ? 2 : 1.5
    const [a, b] = s.pts
    if (this.claude) {
      g.setLineDash([7, 4])
      const tag = 'Claude'
      g.font = '600 10px sans-serif'
      const w = g.measureText(tag).width + 8
      const tx = Math.max(2, Math.min(a.x, width - w - 2))
      // stagger upward so tags of nearby lines do not overlap
      let ty = a.y - 28
      for (let guard = 0; guard < 50; guard++) {
        const hit = this.tagRects.find((r) => tx < r.x + r.w && tx + w > r.x && ty < r.y + 13 && ty + 13 > r.y)
        if (!hit) break
        ty = hit.y - 14
      }
      this.tagRects.push({ x: tx, y: ty, w })
      g.fillStyle = rgba(d.color, 0.9)
      g.fillRect(tx, ty, w, 13)
      g.fillStyle = '#131722'
      g.fillText(tag, tx + 4, ty + 10)
      g.font = TEXT_FONT
      g.fillStyle = d.color
    }
    switch (d.type) {
      case 'trend':
        g.beginPath()
        g.moveTo(a.x, a.y)
        g.lineTo(b.x, b.y)
        g.stroke()
        break
      case 'hline': {
        g.beginPath()
        g.moveTo(0, a.y)
        g.lineTo(width, a.y)
        g.stroke()
        const price = d.points[0].price
        const label = d.label || fmtPrice(price)
        g.fillStyle = rgba(d.color, 0.9)
        const w = g.measureText(label).width + 8
        g.fillRect(width - w - 4, a.y - 16, w, 15)
        g.fillStyle = '#131722'
        g.fillText(label, width - w, a.y - 5)
        break
      }
      case 'vline':
        g.beginPath()
        g.moveTo(a.x, 0)
        g.lineTo(a.x, 5000)
        g.stroke()
        break
      case 'rect': {
        const { x1, y1, x2, y2 } = s.box!
        g.fillStyle = rgba(d.color, 0.15)
        g.fillRect(x1, y1, x2 - x1, y2 - y1)
        g.strokeRect(x1, y1, x2 - x1, y2 - y1)
        break
      }
      case 'fib': {
        const x1 = Math.min(a.x, b.x)
        const x2 = Math.max(a.x, b.x)
        g.setLineDash([4, 4])
        g.globalAlpha = 0.6
        g.beginPath()
        g.moveTo(a.x, a.y)
        g.lineTo(b.x, b.y)
        g.stroke()
        g.setLineDash([])
        g.globalAlpha = 1
        let prevY: number | null = null
        FIB_LEVELS.forEach((lv, i) => {
          const y = priceToY(this.ctx, fibPrice(d, lv))
          if (y === null) return
          if (prevY !== null) {
            g.fillStyle = rgba(d.color, i % 2 ? 0.08 : 0.04)
            g.fillRect(x1, Math.min(prevY, y), x2 - x1, Math.abs(y - prevY))
          }
          prevY = y
          g.strokeStyle = d.color
          g.lineWidth = 1
          g.beginPath()
          g.moveTo(x1, y)
          g.lineTo(x2, y)
          g.stroke()
          g.fillStyle = d.color
          g.fillText(`${lv} (${fmtPrice(fibPrice(d, lv))})`, x1 + 4, y - 3)
        })
        break
      }
      case 'text': {
        const label = d.label || 'Text'
        g.fillStyle = rgba('#1e222d', 0.9)
        g.fillRect(s.box!.x1, s.box!.y1, s.box!.x2 - s.box!.x1, s.box!.y2 - s.box!.y1)
        g.strokeStyle = d.color
        g.lineWidth = 1
        g.strokeRect(s.box!.x1, s.box!.y1, s.box!.x2 - s.box!.x1, s.box!.y2 - s.box!.y1)
        g.fillStyle = d.color
        g.fillText(label, a.x, a.y + 4)
        break
      }
    }
    if (selected) {
      const handles = d.type === 'trend' || d.type === 'fib' || d.type === 'rect' ? s.pts : []
      for (const p of handles) {
        g.beginPath()
        g.arc(p.x, p.y, 5, 0, Math.PI * 2)
        g.fillStyle = '#131722'
        g.fill()
        g.strokeStyle = d.color
        g.lineWidth = 2
        g.stroke()
      }
    }
    g.restore()
  }
}
