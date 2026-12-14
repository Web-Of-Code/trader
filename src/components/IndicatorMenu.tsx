import { Activity } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { DEFAULT_CONFIG, type IndicatorConfig } from '../indicators/config'

interface Props {
  config: IndicatorConfig
  onChange: (c: IndicatorConfig) => void
}

function Num({
  value,
  min,
  max,
  step,
  onCommit,
  label,
}: {
  value: number
  min: number
  max: number
  step?: number
  onCommit: (n: number) => void
  label: string
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  const commit = () => {
    const n = Number(text)
    if (text !== '' && Number.isFinite(n) && n >= min && n <= max) onCommit(n)
    else setText(String(value))
  }
  return (
    <input
      aria-label={label}
      type="number"
      min={min}
      max={max}
      step={step ?? 1}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && commit()}
      className="w-14 rounded border border-border bg-bg px-1 py-0.5 text-right text-xs tabular-nums text-text"
    />
  )
}

function Row({
  label,
  checked,
  onToggle,
  children,
}: {
  label: string
  checked: boolean
  onToggle: (v: boolean) => void
  children: ReactNode
}) {
  return (
    <div className="flex items-center gap-2 py-1 text-sm">
      <input type="checkbox" aria-label={label} checked={checked} onChange={(e) => onToggle(e.target.checked)} />
      <span className="flex-1">{label}</span>
      {children}
    </div>
  )
}

export default function IndicatorMenu({ config, onChange }: Props) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])

  const set = <K extends keyof IndicatorConfig>(k: K, patch: Partial<IndicatorConfig[K]>) =>
    onChange({ ...config, [k]: { ...config[k], ...patch } })

  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-1.5 rounded px-2 py-1 text-sm hover:bg-border">
        <Activity className="size-4" /> Indicators
      </button>
      {open && (
        <div
          data-testid="indicator-menu"
          className="absolute left-0 top-full z-50 mt-1 w-72 rounded border border-border bg-panel p-3 shadow-lg"
        >
          <div className="mb-1 text-xs uppercase text-muted">Overlays</div>
          {(['sma20', 'sma50', 'sma200'] as const).map((k, i) => (
            <Row key={k} label="SMA" checked={config[k].enabled} onToggle={(v) => set(k, { enabled: v })}>
              <Num label={`SMA ${i + 1} period`} value={config[k].period} min={1} max={500} onCommit={(n) => set(k, { period: n })} />
            </Row>
          ))}
          <Row label="EMA" checked={config.ema.enabled} onToggle={(v) => set('ema', { enabled: v })}>
            <Num label="EMA period" value={config.ema.period} min={1} max={500} onCommit={(n) => set('ema', { period: n })} />
          </Row>
          <Row label="Bollinger Bands" checked={config.bb.enabled} onToggle={(v) => set('bb', { enabled: v })}>
            <Num label="BB period" value={config.bb.period} min={2} max={500} onCommit={(n) => set('bb', { period: n })} />
            <Num label="BB multiplier" value={config.bb.mult} min={0.1} max={10} step={0.1} onCommit={(n) => set('bb', { mult: n })} />
          </Row>
          <div className="mb-1 mt-2 text-xs uppercase text-muted">Panes</div>
          <Row label="RSI" checked={config.rsi.enabled} onToggle={(v) => set('rsi', { enabled: v })}>
            <Num label="RSI period" value={config.rsi.period} min={1} max={500} onCommit={(n) => set('rsi', { period: n })} />
          </Row>
          <Row label="MACD" checked={config.macd.enabled} onToggle={(v) => set('macd', { enabled: v })}>
            <Num label="MACD fast" value={config.macd.fast} min={1} max={200} onCommit={(n) => set('macd', { fast: n })} />
            <Num label="MACD slow" value={config.macd.slow} min={2} max={400} onCommit={(n) => set('macd', { slow: n })} />
            <Num label="MACD signal" value={config.macd.signal} min={1} max={200} onCommit={(n) => set('macd', { signal: n })} />
          </Row>
          <button onClick={() => onChange(structuredClone(DEFAULT_CONFIG))} className="mt-2 text-xs text-muted hover:text-text">
            Reset to defaults
          </button>
        </div>
      )}
    </div>
  )
}
