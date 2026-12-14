import clsx from 'clsx'
import { ChevronDown, ChevronRight, Plus, X } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { loadSymbols, prefetchCandles } from '../engine/client'
import type { MarketSymbol, Timeframe } from '../exchanges/types'
import { useOrderBook, useTickers, useTrades } from '../hooks/useMarketData'

export function fmtPrice(p: number): string {
  const abs = Math.abs(p)
  const d = abs >= 1000 ? 2 : abs >= 1 ? 3 : abs >= 0.01 ? 5 : 8
  return p.toLocaleString('en-US', { minimumFractionDigits: Math.min(d, 2), maximumFractionDigits: d })
}
const fmtSize = (s: number) => (s >= 100 ? s.toFixed(1) : s >= 1 ? s.toFixed(3) : s.toFixed(5))

/** Header with collapse toggle; body only mounts when open. */
export function Section({
  title,
  open,
  onToggle,
  right,
  children,
}: {
  title: string
  open: boolean
  onToggle: () => void
  right?: ReactNode
  children: ReactNode
}) {
  return (
    <>
      <div className="flex h-7 shrink-0 items-center gap-1 border-b border-border px-2 text-xs font-semibold uppercase tracking-wide text-muted">
        <button onClick={onToggle} className="flex flex-1 items-center gap-1 text-left hover:text-text" aria-expanded={open}>
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          {title}
        </button>
        {right}
      </div>
      {open && <div className="min-h-0 flex-1 overflow-auto">{children}</div>}
    </>
  )
}

const WATCH_KEY = 'trader.watchlist'
const DEFAULT_WATCH = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD', 'DOGE-USD', 'ADA-USD']

function loadWatch(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(WATCH_KEY) ?? 'null')
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v
  } catch {
    /* ignore */
  }
  return DEFAULT_WATCH
}

/** Hover this long before prefetching, so sweeping the mouse over the list fetches nothing. */
const PREFETCH_HOVER_MS = 150

export function Watchlist({ symbol, tf, onSelect }: { symbol: string; tf: Timeframe; onSelect: (id: string) => void }) {
  const [list, setList] = useState<string[]>(loadWatch)
  const [query, setQuery] = useState('')
  const [all, setAll] = useState<MarketSymbol[]>([])
  const tickers = useTickers(list)

  useEffect(() => {
    try {
      localStorage.setItem(WATCH_KEY, JSON.stringify(list))
    } catch {
      /* ignore */
    }
  }, [list])
  useEffect(() => {
    let cancelled = false
    loadSymbols()
      .then((s) => !cancelled && setAll(s))
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const q = query.trim().toUpperCase()
  const shown = q ? list.filter((s) => s.includes(q)) : list
  const addable = useMemo(
    () => (q ? all.filter((s) => s.id.includes(q) && !list.includes(s.id)).slice(0, 8) : []),
    [all, list, q],
  )

  return (
    <div className="flex flex-col text-xs">
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search / add symbol"
        className="m-2 rounded border border-border bg-bg px-2 py-1 text-text outline-none focus:border-accent"
      />
      {shown.map((id) => {
        const t = tickers[id]
        const pct = t && t.open24h ? ((t.price - t.open24h) / t.open24h) * 100 : null
        return (
          <div
            key={id}
            data-testid="watch-row"
            data-symbol={id}
            onClick={() => onSelect(id)}
            onMouseEnter={(e) => {
              const el = e.currentTarget
              const t = setTimeout(() => id !== symbol && void prefetchCandles(id, tf), PREFETCH_HOVER_MS)
              el.addEventListener('mouseleave', () => clearTimeout(t), { once: true })
            }}
            className={clsx(
              'group flex cursor-pointer items-center px-2 py-1 hover:bg-border',
              id === symbol && 'bg-border/60',
            )}
          >
            <span className="w-20 font-medium text-text">{id.replace('-USD', '')}</span>
            <span className="flex-1 text-right tabular-nums">{t ? fmtPrice(t.price) : '—'}</span>
            <span
              className={clsx(
                'w-16 text-right tabular-nums',
                pct === null ? 'text-muted' : pct >= 0 ? 'text-up' : 'text-down',
              )}
            >
              {pct === null ? '' : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`}
            </span>
            <button
              title="Remove"
              onClick={(e) => {
                e.stopPropagation()
                setList((l) => l.filter((x) => x !== id))
              }}
              className="ml-1 hidden text-muted hover:text-down group-hover:block"
            >
              <X className="size-3" />
            </button>
          </div>
        )
      })}
      {addable.length > 0 && (
        <div className="mt-1 border-t border-border pt-1">
          {addable.map((s) => (
            <button
              key={s.id}
              onClick={() => {
                setList((l) => [...l, s.id])
                setQuery('')
              }}
              className="flex w-full items-center gap-1 px-2 py-1 text-left text-muted hover:bg-border hover:text-text"
            >
              <Plus className="size-3" /> {s.id}
            </button>
          ))}
        </div>
      )}
      {shown.length === 0 && addable.length === 0 && <div className="px-2 py-2 text-muted">No matches</div>}
    </div>
  )
}

const GROUP_KEY = 'trader.bookGroup'
const GROUP_MULTS = [1, 5, 10, 50, 100, 500]

/** Grouping steps scaled to the price: BTC near 68,000 gives 0.1, 0.5, 1, 5, 10, 50. */
function bookSteps(price: number): number[] {
  const base = 10 ** (Math.floor(Math.log10(price)) - 5)
  return GROUP_MULTS.map((m) => Number((m * base).toPrecision(3)))
}

const stepDecimals = (step: number) => Math.max(0, -Math.floor(Math.log10(step) + 1e-9))
const fmtStep = (step: number) => step.toLocaleString('en-US', { maximumFractionDigits: stepDecimals(step) })

function loadGroupLevel(): number {
  try {
    const v = Number(localStorage.getItem(GROUP_KEY))
    return Number.isInteger(v) && v >= 0 && v <= GROUP_MULTS.length ? v : 0
  } catch {
    return 0
  }
}

/**
 * Order book with optional price grouping. The chosen level (None, or the 1st..6th step) is saved
 * globally; the steps themselves are scaled to the symbol's price when its first book arrives.
 * Mount with `key={symbol}` so the reference price resets per symbol.
 */
export function OrderBookPanel({ symbol, enabled }: { symbol: string; enabled: boolean }) {
  const [level, setLevel] = useState(loadGroupLevel)
  const [refPrice, setRefPrice] = useState<number | null>(null)
  const steps = refPrice ? bookSteps(refPrice) : []
  const step = level > 0 && steps.length > 0 ? steps[level - 1] : 0
  const { book } = useOrderBook(symbol, enabled, step)
  // First price seen for this symbol fixes the step choices (state set during render, no effect).
  const firstPrice = book?.bids[0]?.price ?? book?.asks[0]?.price
  if (refPrice === null && firstPrice) setRefPrice(firstPrice)
  if (!book) return <div className="p-3 text-xs text-muted">Waiting for book…</div>
  const maxSize = Math.max(1e-12, ...book.bids.map((l) => l.size), ...book.asks.map((l) => l.size))
  const spread =
    book.spread ?? (book.bids[0] && book.asks[0] ? book.asks[0].price - book.bids[0].price : undefined)
  const fmtLevel = (p: number) =>
    step > 0
      ? p.toLocaleString('en-US', { minimumFractionDigits: stepDecimals(step), maximumFractionDigits: stepDecimals(step) })
      : fmtPrice(p)
  const choose = (v: number) => {
    setLevel(v)
    try {
      localStorage.setItem(GROUP_KEY, String(v))
    } catch {
      // storage unavailable: keep the choice for this session only
    }
  }
  const row = (l: { price: number; size: number }, side: 'bid' | 'ask') => (
    <div key={l.price} className="relative flex px-2 py-px" data-side={side}>
      <div
        className={clsx('absolute inset-y-0 right-0', side === 'bid' ? 'bg-up/20' : 'bg-down/20')}
        style={{ width: `${(l.size / maxSize) * 100}%` }}
      />
      <span className={clsx('relative flex-1 tabular-nums', side === 'bid' ? 'text-up' : 'text-down')}>
        {fmtLevel(l.price)}
      </span>
      <span className="relative tabular-nums">{fmtSize(l.size)}</span>
    </div>
  )
  return (
    <div className="flex flex-col text-xs" data-testid="orderbook">
      <div className="flex items-center px-2 py-0.5 text-muted">
        <span className="flex-1">Price</span>
        <label className="mr-3 flex items-center gap-1">
          <span className="sr-only">Group prices</span>
          <select
            value={level}
            onChange={(e) => choose(Number(e.target.value))}
            disabled={steps.length === 0}
            className="rounded border border-border bg-panel px-1 py-0 text-xs text-text"
            data-testid="book-group"
            title="Group price levels"
          >
            <option value={0}>No grouping</option>
            {steps.map((s, i) => (
              <option key={i + 1} value={i + 1}>
                Group {fmtStep(s)}
              </option>
            ))}
          </select>
        </label>
        <span>Size</span>
      </div>
      {[...book.asks].reverse().map((l) => row(l, 'ask'))}
      <div className="border-y border-border px-2 py-1 text-muted">
        Spread{' '}
        {spread !== undefined ? fmtPrice(spread) : '—'}
      </div>
      {book.bids.map((l) => row(l, 'bid'))}
    </div>
  )
}

export function TradesPanel({ symbol, enabled }: { symbol: string; enabled: boolean }) {
  const { trades } = useTrades(symbol, enabled)
  if (trades.length === 0) return <div className="p-3 text-xs text-muted">Waiting for trades…</div>
  return (
    <div className="flex flex-col text-xs" data-testid="trades">
      <div className="flex px-2 py-0.5 text-muted">
        <span className="flex-1">Price</span>
        <span className="w-16 text-right">Size</span>
        <span className="w-16 text-right">Time</span>
      </div>
      {trades.map((t) => (
        <div key={`${t.id}-${t.time}`} className="flex px-2 py-px" data-side={t.side}>
          <span className={clsx('flex-1 tabular-nums', t.side === 'buy' ? 'text-up' : 'text-down')}>
            {fmtPrice(t.price)}
          </span>
          <span className="w-16 text-right tabular-nums">{fmtSize(t.size)}</span>
          <span className="w-16 text-right tabular-nums text-muted">
            {new Date(t.time * 1000).toLocaleTimeString('en-GB')}
          </span>
        </div>
      ))}
    </div>
  )
}
