import clsx from 'clsx'
import {
  Minus,
  MousePointer2,
  MoveDiagonal,
  Redo2,
  Ruler,
  Square,
  Trash2,
  Eraser,
  Type,
  Undo2,
  Eye,
  EyeOff,
  Sparkles,
  SeparatorVertical,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { startBridgeClient, type BridgeState } from './bridge/client'
import { DrawingStore } from './drawings/store'
import type { Tool } from './drawings/types'
import Chart from './components/Chart'
import IndicatorMenu from './components/IndicatorMenu'
import SidePanel from './components/SidePanel'
import SymbolPicker from './components/SymbolPicker'
import { loadConfig, saveConfig } from './indicators/config'
import type { FeedStatus } from './exchanges/feed'
import { checkExchanges } from './engine/client'
import { EXCHANGES, type ExchangeHealth } from './exchanges/meta'
import { TIMEFRAMES, type Timeframe } from './exchanges/types'

const TOOLS: { icon: typeof Minus; label: string; tool: Tool }[] = [
  { icon: MousePointer2, label: 'Select', tool: 'select' },
  { icon: MoveDiagonal, label: 'Trend line', tool: 'trend' },
  { icon: Minus, label: 'Horizontal line', tool: 'hline' },
  { icon: SeparatorVertical, label: 'Vertical line', tool: 'vline' },
  { icon: Ruler, label: 'Fib retracement', tool: 'fib' },
  { icon: Square, label: 'Rectangle zone', tool: 'rect' },
  { icon: Type, label: 'Text note', tool: 'text' },
]

function ExchangeStatus() {
  const [health, setHealth] = useState<ExchangeHealth | null>(null)

  useEffect(() => {
    let cancelled = false
    checkExchanges().then((h) => !cancelled && setHealth(h))
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="flex items-center gap-3 text-xs text-muted">
      {EXCHANGES.map((e) => {
        const state = health?.[e.id]
        return (
          <span key={e.id} className="flex items-center gap-1.5">
            <span
              className={clsx(
                'size-2 rounded-full',
                state === undefined || state === null
                  ? 'bg-muted animate-pulse'
                  : state
                    ? 'bg-up'
                    : 'bg-down',
              )}
            />
            {e.name}
          </span>
        )
      })}
    </div>
  )
}

/**
 * Undo/redo/delete/clear buttons. They subscribe to the drawing stores themselves so a drag
 * (one store change per mouse move) re-renders only these buttons, not the whole app.
 */
function DrawingActions({ store, claudeStore, className }: { store: DrawingStore; claudeStore: DrawingStore; className: string }) {
  useSyncExternalStore(store.subscribe, store.getVersion)
  useSyncExternalStore(claudeStore.subscribe, claudeStore.getVersion)
  return (
    <>
      <button title="Undo (Ctrl+Z)" data-action="undo" disabled={!store.canUndo} onClick={() => store.undo()} className={className}>
        <Undo2 className="size-5" />
      </button>
      <button title="Redo (Ctrl+Y)" data-action="redo" disabled={!store.canRedo} onClick={() => store.redo()} className={className}>
        <Redo2 className="size-5" />
      </button>
      <button
        title="Delete selected (Del)"
        data-action="delete"
        disabled={!store.selectedId && !claudeStore.selectedId}
        onClick={() => (store.selectedId ? store.removeSelected() : claudeStore.removeSelected())}
        className={className}
      >
        <Trash2 className="size-5" />
      </button>
      <button
        title="Clear all drawings"
        data-action="clear"
        disabled={store.drawings.length === 0}
        onClick={() => store.clear()}
        className={className}
      >
        <Eraser className="size-5" />
      </button>
    </>
  )
}

/** "Claude (n)" header label; subscribes to the Claude store on its own. */
function ClaudeCount({ claudeStore }: { claudeStore: DrawingStore }) {
  useSyncExternalStore(claudeStore.subscribe, claudeStore.getVersion)
  const n = claudeStore.drawings.length
  return <>Claude{n > 0 ? ` (${n})` : ''}</>
}

const STORAGE = { symbol: 'trader.symbol', tf: 'trader.tf' }

function loadSaved<T extends string>(key: string, fallback: T, valid?: readonly string[]): T {
  try {
    const v = localStorage.getItem(key)
    if (v && (!valid || valid.includes(v))) return v as T
  } catch {
    /* storage unavailable */
  }
  return fallback
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* storage unavailable */
  }
}

function FeedIndicator({ status }: { status: FeedStatus | null }) {
  const state = status?.state ?? 'connecting'
  const label =
    state === 'open'
      ? 'Live'
      : state === 'connecting'
        ? 'Connecting'
        : state === 'reconnecting'
          ? 'Reconnecting'
          : 'Disconnected'
  const name = status?.exchange ? EXCHANGES.find((e) => e.id === status.exchange)?.name : null
  return (
    <span
      data-testid="feed-status"
      data-state={state}
      title={status?.error}
      className="flex items-center gap-1.5 text-xs"
    >
      <span
        className={clsx(
          'size-2 rounded-full',
          state === 'open' ? 'bg-up' : state === 'closed' ? 'bg-down' : 'animate-pulse bg-amber-400',
        )}
      />
      {label}
      {name && (
        <span className="text-muted">
          · {name}
          {status?.fallback ? ' (fallback)' : ''}
        </span>
      )}
    </span>
  )
}

export default function App() {
  const [tf, setTf] = useState<Timeframe>(() => loadSaved<Timeframe>(STORAGE.tf, '1h', TIMEFRAMES))
  const [symbol, setSymbol] = useState<string>(() => loadSaved<string>(STORAGE.symbol, 'BTC-USD'))
  const [feedStatus, setFeedStatus] = useState<FeedStatus | null>(null)
  const [indicators, setIndicators] = useState(loadConfig)
  const [panelW, setPanelW] = useState(300)

  useEffect(() => save(STORAGE.tf, tf), [tf])
  useEffect(() => save(STORAGE.symbol, symbol), [symbol])
  useEffect(() => saveConfig(indicators), [indicators])

  const store = useMemo(() => new DrawingStore(), [])
  const [tool, setTool] = useState<Tool>('select')

  // Claude layer: its own store, never mixed with the user's drawings.
  const claudeStore = useMemo(() => new DrawingStore('trader.drawings.claude.'), [])
  const [claudeVisible, setClaudeVisible] = useState(() => loadSaved<string>('trader.claudeVisible', '1') === '1')
  useEffect(() => save('trader.claudeVisible', claudeVisible ? '1' : '0'), [claudeVisible])
  const [bridge, setBridge] = useState<BridgeState>('offline')
  const live = useRef({ symbol, tf, indicators })
  live.current = { symbol, tf, indicators }
  const bridgeRef = useRef<ReturnType<typeof startBridgeClient> | null>(null)
  useEffect(() => {
    const b = startBridgeClient(
      { claudeStore, getSymbol: () => live.current.symbol, getTf: () => live.current.tf, getIndicators: () => live.current.indicators },
      setBridge,
    )
    bridgeRef.current = b
    return () => b.stop()
  }, [claudeStore])
  useEffect(() => bridgeRef.current?.notify(), [symbol, tf, indicators])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return
      const mod = e.ctrlKey || e.metaKey
      if (e.key === 'Escape') {
        store.setDraft(null)
        setTool('select')
        store.select(null)
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (store.selectedId) {
          e.preventDefault()
          store.removeSelected()
        } else if (claudeStore.selectedId) {
          e.preventDefault()
          claudeStore.removeSelected()
        }
      } else if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) store.redo()
        else store.undo()
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        store.redo()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [store, claudeStore])

  const pickTool = (t: Tool) => {
    store.setDraft(null)
    setTool(t)
  }
  const actionBtn = 'flex size-9 items-center justify-center rounded text-muted hover:bg-border hover:text-text disabled:opacity-30 disabled:hover:bg-transparent'

  return (
    <div
      className="grid h-full grid-rows-[48px_1fr_28px]"
      style={{ gridTemplateColumns: `48px minmax(0,1fr) ${panelW}px` }}
    >
      <header className="col-span-3 flex items-center gap-4 border-b border-border bg-panel px-3">
        <img src="/logo.png" alt="Trader" className="size-8 rounded-md" />
        <SymbolPicker symbol={symbol} onChange={setSymbol} />
        <div className="flex items-center gap-1">
          {TIMEFRAMES.map((t) => (
            <button
              key={t}
              onClick={() => setTf(t)}
              className={clsx(
                'rounded px-2 py-1 text-sm hover:bg-border',
                t === tf ? 'text-accent' : 'text-text',
              )}
            >
              {t}
            </button>
          ))}
        </div>
        <IndicatorMenu config={indicators} onChange={setIndicators} />
        <div className="ml-auto flex items-center gap-5">
          <span
            data-testid="bridge-status"
            data-state={bridge}
            title="Claude bridge (npm run bridge)"
            className="flex items-center gap-1.5 text-xs"
          >
            <Sparkles className="size-3.5 text-violet-400" />
            <span className={clsx('size-2 rounded-full', bridge === 'open' ? 'bg-up' : 'bg-muted')} />
            <ClaudeCount claudeStore={claudeStore} />
          </span>
          <FeedIndicator status={feedStatus} />
          <ExchangeStatus />
        </div>
      </header>

      <aside className="flex flex-col items-center gap-1 border-r border-border bg-panel py-2">
        {TOOLS.map(({ icon: Icon, label, tool: t }) => (
          <button
            key={label}
            title={label}
            data-tool={t}
            onClick={() => pickTool(t)}
            className={clsx(
              'flex size-9 items-center justify-center rounded hover:bg-border hover:text-text',
              t === tool ? 'bg-border text-accent' : 'text-muted',
            )}
          >
            <Icon className="size-5" />
          </button>
        ))}
        <div className="my-1 h-px w-6 bg-border" />
        <DrawingActions store={store} claudeStore={claudeStore} className={actionBtn} />
        <div className="my-1 h-px w-6 bg-border" />
        <button
          title={claudeVisible ? 'Hide Claude drawings' : 'Show Claude drawings'}
          data-action="claude-toggle"
          onClick={() => setClaudeVisible((v) => !v)}
          className={clsx(actionBtn, claudeVisible && 'text-violet-400')}
        >
          {claudeVisible ? <Eye className="size-5" /> : <EyeOff className="size-5" />}
        </button>
      </aside>

      <main className="relative min-h-0 min-w-0">
        <Chart symbol={symbol} tf={tf} onStatus={setFeedStatus} indicators={indicators} store={store} claudeStore={claudeStore} claudeVisible={claudeVisible} tool={tool} onToolChange={setTool} />
      </main>

      <SidePanel symbol={symbol} tf={tf} onSelect={setSymbol} onWidth={setPanelW} />

      <footer className="col-span-3 flex items-center border-t border-border bg-panel px-3 text-xs text-muted">
        Charts by TradingView Lightweight Charts
      </footer>
    </div>
  )
}
