import { isBlocked, liveSockets, netStats } from './net'
import type { ConnectionState } from './types'

export interface ReconnectingSocketOptions {
  url: string
  /** Called on every (re)connect; send subscribe messages here. */
  onOpen: (ws: WebSocket) => void
  onMessage: (data: unknown) => void
  onState?: (s: ConnectionState) => void
  /** Force a reconnect when nothing arrives for this long (silent drops). */
  staleMs?: number
}

const BACKOFF_BASE_MS = 1000
const BACKOFF_MAX_MS = 30000

/**
 * WebSocket that reconnects forever with exponential backoff + jitter and a stale-data watchdog.
 * close() is final: it cancels timers, detaches handlers and closes the socket.
 */
export function openReconnectingSocket(opts: ReconnectingSocketOptions): () => void {
  const { url, onOpen, onMessage, onState, staleMs = 20000 } = opts
  let ws: WebSocket | null = null
  let attempts = 0
  let stopped = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let watchdog: ReturnType<typeof setInterval> | undefined
  let lastMessage = 0

  const setState = (s: ConnectionState) => {
    if (!stopped) onState?.(s)
  }

  const scheduleRetry = () => {
    if (stopped || retryTimer) return
    setState('reconnecting')
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempts) * (0.75 + Math.random() * 0.5)
    attempts += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      connect()
    }, delay)
  }

  const detach = (sock: WebSocket) => {
    sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null
    liveSockets.delete(sock)
    try {
      sock.close()
    } catch {
      /* already closed */
    }
  }

  const connect = () => {
    if (stopped) return
    setState(attempts === 0 ? 'connecting' : 'reconnecting')
    // A blocked URL (dev outage test) gets an address that fails to connect, like a real outage.
    const sock = new WebSocket(isBlocked(url) ? 'wss://blocked.invalid/' : url)
    ws = sock
    liveSockets.add(sock)
    sock.onopen = () => {
      if (stopped || ws !== sock) return
      attempts = 0
      lastMessage = Date.now()
      setState('open')
      onOpen(sock)
    }
    sock.onmessage = (ev) => {
      if (stopped || ws !== sock) return
      lastMessage = Date.now()
      netStats.messages++
      netStats.bytes += (ev.data as string).length
      try {
        onMessage(JSON.parse(ev.data as string))
      } catch {
        /* ignore malformed frame */
      }
    }
    const lost = () => {
      if (ws !== sock) return
      detach(sock)
      ws = null
      scheduleRetry()
    }
    sock.onclose = lost
    sock.onerror = lost
  }

  watchdog = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN && Date.now() - lastMessage > staleMs) {
      const sock = ws
      detach(sock)
      ws = null
      scheduleRetry()
    }
  }, 5000)

  connect()

  return () => {
    stopped = true
    clearTimeout(retryTimer)
    clearInterval(watchdog)
    if (ws) detach(ws)
    ws = null
  }
}
