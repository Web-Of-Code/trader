import clsx from 'clsx'
import { ChevronDown, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MarketSymbol } from '../exchanges'
import { loadSymbols } from '../engine/client'

const FALLBACK = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'DOT'].map((b) => ({
  id: `${b}-USD`,
  base: b,
  quote: 'USD',
}))

interface Props {
  symbol: string
  onChange: (id: string) => void
}

export default function SymbolPicker({ symbol, onChange }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [symbols, setSymbols] = useState<MarketSymbol[]>(FALLBACK)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let cancelled = false
    loadSymbols()
      .then((s) => !cancelled && setSymbols(s))
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const shown = useMemo(() => {
    const q = query.trim().toUpperCase()
    return (q ? symbols.filter((s) => s.id.includes(q)) : symbols).slice(0, 100)
  }, [symbols, query])

  const pick = (id: string) => {
    onChange(id)
    setOpen(false)
    setQuery('')
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1.5 rounded px-2 py-1 font-semibold hover:bg-border"
      >
        {symbol}
        <ChevronDown className="size-4 text-muted" />
      </button>
      {open && (
        <div className="absolute left-0 top-full z-50 mt-1 w-64 rounded border border-border bg-panel shadow-lg">
          <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
            <Search className="size-4 text-muted" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && shown[0]) pick(shown[0].id)
                if (e.key === 'Escape') setOpen(false)
              }}
              placeholder="Search symbol"
              className="w-full bg-transparent text-sm outline-none placeholder:text-muted"
            />
          </div>
          <ul className="max-h-72 overflow-y-auto py-1">
            {shown.map((s) => (
              <li key={s.id}>
                <button
                  onClick={() => pick(s.id)}
                  className={clsx(
                    'flex w-full items-center justify-between px-3 py-1.5 text-left text-sm hover:bg-border',
                    s.id === symbol && 'text-accent',
                  )}
                >
                  <span>{s.base}</span>
                  <span className="text-xs text-muted">{s.id}</span>
                </button>
              </li>
            ))}
            {shown.length === 0 && <li className="px-3 py-2 text-sm text-muted">No matches</li>}
          </ul>
        </div>
      )}
    </div>
  )
}
