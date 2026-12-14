import { exchanges } from './index'
import type { ConnectionState, ExchangeAdapter, Unsubscribe } from './types'

/** Consecutive failed reconnects on one exchange before the next one is tried. */
const FAILOVER_AFTER = 4

export interface PanelStatus {
  state: ConnectionState
  exchange: ExchangeAdapter['id']
}

/**
 * Runs one live subscription on the first exchange, failing over to the next after repeated
 * reconnect failures. Exactly one subscription is open at a time; the returned fn closes it.
 */
export function subscribeWithFailover(
  start: (ex: ExchangeAdapter, onState: (s: ConnectionState) => void) => Unsubscribe,
  onStatus: (s: PanelStatus) => void,
  onSwitch?: () => void,
): Unsubscribe {
  let stopped = false
  let unsub: Unsubscribe | null = null
  let idx = 0

  const open = () => {
    const ex = exchanges[idx % exchanges.length]
    let failures = 0
    let dead = false
    unsub = start(ex, (s) => {
      if (stopped || dead) return
      if (s === 'open') failures = 0
      if (s === 'reconnecting') failures += 1
      onStatus({ state: s, exchange: ex.id })
      if (failures >= FAILOVER_AFTER && exchanges.length > 1) {
        dead = true
        queueMicrotask(() => {
          if (stopped) return
          unsub?.()
          unsub = null
          idx += 1
          onSwitch?.()
          open()
        })
      }
    })
  }
  open()

  return () => {
    stopped = true
    unsub?.()
    unsub = null
  }
}
