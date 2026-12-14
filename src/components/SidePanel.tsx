import { memo, useCallback, useEffect, useState, type PointerEvent as RPointerEvent } from 'react'
import type { Timeframe } from '../exchanges/types'
import { usePageActive } from '../hooks/useMarketData'
import { OrderBookPanel, Section, TradesPanel, Watchlist } from './Panels'

const LAYOUT_KEY = 'trader.sidepanel'
const MIN_W = 220
const MAX_W = 600
const MIN_H = 80

interface Layout {
  width: number
  watchH: number
  bookH: number
  open: { watch: boolean; book: boolean; trades: boolean }
}
const DEFAULT: Layout = { width: 300, watchH: 220, bookH: 320, open: { watch: true, book: true, trades: true } }

function load(): Layout {
  try {
    const v = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null')
    if (v && typeof v.width === 'number' && typeof v.watchH === 'number' && typeof v.bookH === 'number' && v.open) {
      return { ...DEFAULT, ...v, open: { ...DEFAULT.open, ...v.open } }
    }
  } catch {
    /* ignore */
  }
  return DEFAULT
}

/** Starts a pointer drag; calls onMove with the delta from the start point. */
function startDrag(e: RPointerEvent, onMove: (dx: number, dy: number) => void) {
  e.preventDefault()
  const x0 = e.clientX
  const y0 = e.clientY
  const move = (ev: PointerEvent) => onMove(ev.clientX - x0, ev.clientY - y0)
  const up = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    document.body.style.userSelect = ''
  }
  document.body.style.userSelect = 'none'
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

interface Props {
  symbol: string
  tf: Timeframe
  onSelect: (id: string) => void
  onWidth: (w: number) => void
}

function SidePanel({ symbol, tf, onSelect, onWidth }: Props) {
  const [layout, setLayout] = useState<Layout>(load)
  useEffect(() => {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout))
    } catch {
      /* ignore */
    }
  }, [layout])
  useEffect(() => onWidth(layout.width), [layout.width, onWidth])

  const toggle = (k: keyof Layout['open']) => setLayout((l) => ({ ...l, open: { ...l.open, [k]: !l.open[k] } }))

  const dragWidth = useCallback(
    (e: RPointerEvent) => {
      const w0 = layout.width
      startDrag(e, (dx) => setLayout((l) => ({ ...l, width: Math.min(MAX_W, Math.max(MIN_W, w0 - dx)) })))
    },
    [layout.width],
  )
  const dragH = (key: 'watchH' | 'bookH') => (e: RPointerEvent) => {
    const h0 = layout[key]
    startDrag(e, (_dx, dy) => setLayout((l) => ({ ...l, [key]: Math.max(MIN_H, h0 + dy) })))
  }

  const { open } = layout
  // Book and trades are the heaviest feeds; drop them while the window is hidden.
  const active = usePageActive()
  const splitter = (key: 'watchH' | 'bookH', show: boolean) =>
    show && (
      <div
        onPointerDown={dragH(key)}
        className="h-1 shrink-0 cursor-row-resize border-b border-border hover:bg-accent/50"
        data-testid={`split-${key}`}
      />
    )

  return (
    <aside className="relative flex min-h-0 flex-col overflow-hidden border-l border-border bg-panel">
      <div
        onPointerDown={dragWidth}
        data-testid="split-width"
        className="absolute inset-y-0 left-0 z-10 w-1 cursor-col-resize hover:bg-accent/50"
      />
      <div className="flex min-h-0 shrink-0 flex-col" style={open.watch ? { height: layout.watchH } : undefined}>
        <Section title="Watchlist" open={open.watch} onToggle={() => toggle('watch')}>
          <Watchlist symbol={symbol} tf={tf} onSelect={onSelect} />
        </Section>
      </div>
      {splitter('watchH', open.watch)}
      <div className="flex min-h-0 shrink-0 flex-col" style={open.book ? { height: layout.bookH } : undefined}>
        <Section title="Order book" open={open.book} onToggle={() => toggle('book')}>
          <OrderBookPanel key={symbol} symbol={symbol} enabled={open.book && active} />
        </Section>
      </div>
      {splitter('bookH', open.book)}
      <div className={open.trades ? 'flex min-h-0 flex-1 flex-col' : 'flex shrink-0 flex-col'}>
        <Section title="Recent trades" open={open.trades} onToggle={() => toggle('trades')}>
          <TradesPanel symbol={symbol} enabled={open.trades && active} />
        </Section>
      </div>
    </aside>
  )
}

export default memo(SidePanel)
