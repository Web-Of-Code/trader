/**
 * Network plumbing shared by the adapters, which run inside the data-engine Worker
 * (`src/engine/engine.worker.ts`). Holds WebSocket traffic counters (forwarded to the UI-thread
 * perf overlay), the live-socket registry used by dev tests, and a dev-only URL block list that
 * lets tests simulate an exchange outage from inside the worker.
 */

/** Totals since load; the worker sends deltas to the UI thread. */
export const netStats = { messages: 0, bytes: 0 }

/** Live sockets (for dev tests: count subscriptions, force drops). */
export const liveSockets = new Set<WebSocket>()

const blocked: string[] = []

/** Replace the block list: any REST or WebSocket URL containing one of these strings fails. */
export function setBlocked(patterns: string[]) {
  blocked.length = 0
  blocked.push(...patterns.filter(Boolean))
}

export const isBlocked = (url: string) => blocked.length > 0 && blocked.some((p) => url.includes(p))

/** `fetch` that honours the block list. */
export function netFetch(url: string, init?: RequestInit): Promise<Response> {
  if (isBlocked(url)) return Promise.reject(new TypeError(`blocked: ${url}`))
  return fetch(url, init)
}

/**
 * Absolute base for same-origin proxy paths such as `/api/kraken`. Worker-relative URLs would
 * otherwise resolve against the worker script's URL; plain Node (tsx) has no origin.
 */
export const ORIGIN: string = (() => {
  try {
    return (globalThis as { location?: { origin?: string } }).location?.origin ?? ''
  } catch {
    return ''
  }
})()
