import type { DrawingStore } from '../drawings/store'
import { sanitize, type Drawing } from '../drawings/types'
import type { IndicatorConfig } from '../indicators/config'
import { chartHandle } from './chartHandle'

const BRIDGE_URL = 'ws://127.0.0.1:8787'
const MAX_CLAUDE_DRAWINGS = 200

export interface BridgeCtx {
  claudeStore: DrawingStore
  getSymbol: () => string
  getTf: () => string
  getIndicators: () => IndicatorConfig
}

export type BridgeState = 'connecting' | 'open' | 'offline'

/**
 * Connects the chart to the local bridge. The browser is the source of truth for Claude's
 * drawings (they persist in localStorage); the bridge only relays requests and caches a snapshot.
 */
export function startBridgeClient(ctx: BridgeCtx, onState: (s: BridgeState) => void) {
  let ws: WebSocket | null = null
  let stopped = false
  let delay = 1000
  let timer: ReturnType<typeof setTimeout> | undefined
  let pushTimer: ReturnType<typeof setTimeout> | undefined

  const snapshot = () => {
    const candles = chartHandle.getCandles()
    const last = candles[candles.length - 1]
    return {
      symbol: ctx.getSymbol(),
      timeframe: ctx.getTf(),
      exchange: chartHandle.getExchange(),
      candleCount: candles.length,
      firstTime: candles[0]?.time ?? null,
      lastCandle: last ?? null,
      visibleLogicalRange: chartHandle.getVisibleRange(),
      indicators: ctx.getIndicators(),
      claudeDrawingCount: ctx.claudeStore.drawings.length,
    }
  }

  const push = () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'state', state: snapshot() }))
  }
  /** Throttled state push; call on any chart change. */
  const schedulePush = () => {
    if (pushTimer) return
    pushTimer = setTimeout(() => {
      pushTimer = undefined
      push()
    }, 1000)
  }

  const handlers: Record<string, (p: Record<string, unknown>) => unknown> = {
    getState: () => snapshot(),
    getCandles: (p) => {
      const all = chartHandle.getCandles()
      const limit = Math.max(1, Math.min(Number(p.limit) || 200, 2000))
      return { symbol: ctx.getSymbol(), timeframe: ctx.getTf(), total: all.length, candles: all.slice(-limit) }
    },
    listDrawings: () => ({ symbol: ctx.getSymbol(), drawings: ctx.claudeStore.drawings }),
    addDrawing: (p) => {
      if (ctx.claudeStore.drawings.length >= MAX_CLAUDE_DRAWINGS) throw new Error('Too many Claude drawings; clear some first.')
      const d = sanitize({ ...(p.drawing as object), id: undefined })
      if (!d) throw new Error('Invalid drawing.')
      const owned: Drawing = { ...d, owner: 'claude' }
      ctx.claudeStore.add(owned)
      ctx.claudeStore.select(null)
      return { id: owned.id, symbol: ctx.getSymbol() }
    },
    removeDrawing: (p) => {
      const id = String(p.id)
      if (!ctx.claudeStore.get(id)) throw new Error('No such Claude drawing.')
      ctx.claudeStore.remove(id)
      return { removed: id }
    },
    clearClaude: () => {
      const n = ctx.claudeStore.drawings.length
      ctx.claudeStore.clear()
      return { cleared: n }
    },
  }

  const connect = () => {
    if (stopped) return
    onState('connecting')
    const sock = new WebSocket(BRIDGE_URL)
    ws = sock
    sock.onopen = () => {
      delay = 1000
      sock.send(JSON.stringify({ t: 'hello', role: 'browser' }))
      onState('open')
      push()
    }
    sock.onmessage = (ev) => {
      let m: { t: string; id?: number; method?: string; params?: Record<string, unknown> }
      try {
        m = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (m.t !== 'req' || !m.method) return
      const fn = handlers[m.method]
      try {
        if (!fn) throw new Error(`Unknown method ${m.method}`)
        sock.send(JSON.stringify({ t: 'res', id: m.id, ok: true, result: fn(m.params ?? {}) }))
      } catch (e) {
        sock.send(JSON.stringify({ t: 'res', id: m.id, ok: false, error: (e as Error).message }))
      }
    }
    sock.onclose = (ev) => {
      if (ws === sock) ws = null
      onState('offline')
      // 4000 = another tab took over the bridge. Do not fight it; reload this tab to reclaim.
      if (stopped || ev.code === 4000) return
      timer = setTimeout(connect, delay)
      delay = Math.min(delay * 2, 15000)
    }
    sock.onerror = () => sock.close()
  }

  connect()
  const unsub = ctx.claudeStore.subscribe(schedulePush)
  const poll = setInterval(schedulePush, 5000)

  return {
    notify: schedulePush,
    stop() {
      stopped = true
      unsub()
      clearInterval(poll)
      clearTimeout(timer)
      clearTimeout(pushTimer)
      ws?.close()
    },
  }
}
