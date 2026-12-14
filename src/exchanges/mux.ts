import type { ConnectionState, Unsubscribe } from './types'
import { openReconnectingSocket } from './ws'

/** One exchange subscription (a channel on a product). `key` identifies it for ref-counting. */
export interface Topic {
  key: string
}

export interface MuxListener<T extends Topic> {
  topics: T[]
  /** Runs on every (re)connect and right away if the socket is already open; reset local state here. */
  onOpen?: () => void
  /** Every parsed frame on the shared socket; listeners filter for their own channel/product. */
  onMessage: (m: unknown) => void
  onState?: (s: ConnectionState) => void
}

export interface Mux<T extends Topic> {
  add: (l: MuxListener<T>) => Unsubscribe
}

/** Wait before unsubscribing a topic nobody uses, so a quick switch back does not churn. */
const UNSUB_DELAY_MS = 1500
/** Wait before closing a socket with no listeners. */
const IDLE_CLOSE_MS = 5000

/**
 * One reconnecting WebSocket per exchange, shared by every feed (candles, trades, book, tickers).
 * Topics are ref-counted, so two listeners on the same stream (for example Coinbase `matches`
 * for both the chart and the trades panel) share one exchange subscription.
 * `encode` turns topics into the exchange's (un)subscribe messages, batching where it can.
 */
export function createMux<T extends Topic>(
  url: string,
  encode: (op: 'subscribe' | 'unsubscribe', topics: T[]) => unknown[],
  staleMs?: number,
): Mux<T> {
  const listeners = new Set<MuxListener<T>>()
  const counts = new Map<string, { n: number; topic: T }>()
  let ws: WebSocket | null = null
  let close: (() => void) | null = null
  let state: ConnectionState = 'closed'
  let unsubTimer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const send = (op: 'subscribe' | 'unsubscribe', topics: T[]) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || topics.length === 0) return
    for (const msg of encode(op, topics)) ws.send(JSON.stringify(msg))
  }

  const ensureOpen = () => {
    clearTimeout(idleTimer)
    if (close) return
    close = openReconnectingSocket({
      url,
      staleMs,
      onState: (s) => {
        state = s
        if (s !== 'open') ws = null
        for (const l of [...listeners]) l.onState?.(s)
      },
      onOpen: (sock) => {
        ws = sock
        for (const l of [...listeners]) l.onOpen?.()
        send('subscribe', [...counts.values()].filter((c) => c.n > 0).map((c) => c.topic))
      },
      onMessage: (m) => {
        for (const l of listeners) l.onMessage(m)
      },
    })
  }

  const flushUnsubs = () => {
    unsubTimer = undefined
    const dead: T[] = []
    for (const [key, c] of counts) {
      if (c.n === 0) {
        dead.push(c.topic)
        counts.delete(key)
      }
    }
    send('unsubscribe', dead)
  }

  return {
    add(l) {
      listeners.add(l)
      ensureOpen()
      const fresh: T[] = []
      const revive: T[] = []
      for (const t of l.topics) {
        const c = counts.get(t.key)
        if (c) {
          if (c.n === 0) {
            // Still subscribed at the exchange (unsubscribe pending). Cycle it so the new
            // listener gets a fresh snapshot (order book, trade history) instead of bare deltas.
            revive.push(t)
            fresh.push(t)
          }
          c.n++
        } else {
          counts.set(t.key, { n: 1, topic: t })
          fresh.push(t)
        }
      }
      if (state === 'open') {
        l.onState?.('open')
        l.onOpen?.()
        send('unsubscribe', revive)
        send('subscribe', fresh)
      } else l.onState?.(state === 'closed' ? 'connecting' : state)

      let removed = false
      return () => {
        if (removed) return
        removed = true
        listeners.delete(l)
        for (const t of l.topics) {
          const c = counts.get(t.key)
          if (c && c.n > 0) c.n--
        }
        if (!unsubTimer) unsubTimer = setTimeout(flushUnsubs, UNSUB_DELAY_MS)
        if (listeners.size === 0) {
          clearTimeout(idleTimer)
          idleTimer = setTimeout(() => {
            if (listeners.size > 0 || !close) return
            clearTimeout(unsubTimer)
            unsubTimer = undefined
            close()
            close = null
            ws = null
            state = 'closed'
            counts.clear()
          }, IDLE_CLOSE_MS)
        }
      }
    },
  }
}

/** Groups topics by a key, keeping first-seen order. */
export function groupBy<T>(items: T[], key: (t: T) => string): T[][] {
  const m = new Map<string, T[]>()
  for (const it of items) {
    const k = key(it)
    const g = m.get(k)
    if (g) g.push(it)
    else m.set(k, [it])
  }
  return [...m.values()]
}
