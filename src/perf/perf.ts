/**
 * Performance overlay and counters. Off by default; enable with `?perf=1` or
 * localStorage['trader.perf'] = '1'. When off, every hook is a cheap no-op.
 * Scripts (npm run soak) read totals from `window.__perf`.
 */

function isEnabled(): boolean {
  try {
    if (new URLSearchParams(location.search).get('perf') === '1') return true
    return localStorage.getItem('trader.perf') === '1'
  } catch {
    return false
  }
}

export const perfEnabled = isEnabled()

interface Totals {
  /** Wall time covered by these totals, ms. */
  elapsedMs: number
  frames: number
  /** Frames that took longer than 1.5x the 60 Hz budget. */
  slowFrames: number
  longTasks: number
  longTaskMs: number
  wsMessages: number
  wsBytes: number
  reactCommits: number
  /** Time from feed start to first candle snapshot, per load, ms. */
  snapshotMs: number[]
}

const fresh = (): Totals => ({
  elapsedMs: 0,
  frames: 0,
  slowFrames: 0,
  longTasks: 0,
  longTaskMs: 0,
  wsMessages: 0,
  wsBytes: 0,
  reactCommits: 0,
  snapshotMs: [],
})

let totals = fresh()
let since = performance.now()

/** Add WebSocket traffic reported by the data-engine worker (sockets live there since O3). */
export function perfWsAdd(messages: number, bytes: number) {
  if (!perfEnabled) return
  totals.wsMessages += messages
  totals.wsBytes += bytes
}

/**
 * Counts React commits in production builds too, via the DevTools global hook that react-dom
 * calls on every commit. Must run before react-dom loads (main.tsx imports this module first).
 */
function hookReactCommits() {
  type Hook = { onCommitFiberRoot?: (...a: unknown[]) => void; [k: string]: unknown }
  const w = window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: Hook }
  const existing = w.__REACT_DEVTOOLS_GLOBAL_HOOK__
  if (existing) {
    const orig = existing.onCommitFiberRoot
    existing.onCommitFiberRoot = (...a: unknown[]) => {
      totals.reactCommits++
      orig?.apply(existing, a)
    }
    return
  }
  let nextId = 1
  w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject: () => nextId++,
    onCommitFiberRoot: () => {
      totals.reactCommits++
    },
    onCommitFiberUnmount: () => {},
    onPostCommitFiberRoot: () => {},
    onScheduleFiberRoot: () => {},
    checkDCE: () => {},
  }
}

/** Record a feed snapshot latency. */
export function perfSnapshot(ms: number) {
  if (!perfEnabled) return
  totals.snapshotMs.push(Math.round(ms))
}

function startCollectors() {
  // Frame pacing.
  let last = performance.now()
  const frame = (t: number) => {
    totals.frames++
    if (t - last > 25) totals.slowFrames++
    last = t
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)

  // Long tasks (> 50 ms on the main thread).
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        totals.longTasks++
        totals.longTaskMs += e.duration
      }
    }).observe({ type: 'longtask', buffered: false })
  } catch {
    /* longtask not supported */
  }
}

function startOverlay() {
  const el = document.createElement('div')
  el.setAttribute('data-testid', 'perf-hud')
  el.style.cssText =
    'position:fixed;right:8px;bottom:36px;z-index:9999;pointer-events:none;font:11px/1.4 ui-monospace,monospace;' +
    'background:rgba(19,23,34,.88);color:#d1d4dc;border:1px solid #2a2e39;border-radius:4px;padding:4px 8px;white-space:pre'
  document.body.appendChild(el)
  let prev = { ...totals, t: performance.now() }
  setInterval(() => {
    const now = performance.now()
    const dt = (now - prev.t) / 1000
    const heap = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize
    el.textContent =
      `fps ${((totals.frames - prev.frames) / dt).toFixed(0)}  slow ${totals.slowFrames - prev.slowFrames}\n` +
      `long ${totals.longTasks - prev.longTasks} (${(totals.longTaskMs - prev.longTaskMs).toFixed(0)} ms)\n` +
      `ws ${((totals.wsMessages - prev.wsMessages) / dt).toFixed(0)}/s  ${((totals.wsBytes - prev.wsBytes) / 1024 / dt).toFixed(0)} KB/s\n` +
      `react ${((totals.reactCommits - prev.reactCommits) / dt).toFixed(0)}/s` +
      (heap ? `  heap ${(heap / 1048576).toFixed(0)} MB` : '')
    prev = { ...totals, t: now }
  }, 1000)
}

if (perfEnabled) {
  hookReactCommits()
  startCollectors()
  if (document.body) startOverlay()
  else window.addEventListener('DOMContentLoaded', startOverlay)
  ;(window as unknown as { __perf: unknown }).__perf = {
    totals: (): Totals => ({ ...totals, elapsedMs: performance.now() - since, snapshotMs: [...totals.snapshotMs] }),
    reset: () => {
      totals = fresh()
      since = performance.now()
    },
  }
}
