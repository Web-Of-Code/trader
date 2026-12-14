import type { ExchangeAdapter } from './types'

/**
 * Exchange ids and display names for the UI thread. The adapters themselves run in the data-engine
 * Worker, so UI code imports this instead of `./index` (which would bundle the adapters).
 * Order matches `exchanges` in `./index`: Coinbase primary, Kraken fallback.
 */
export const EXCHANGES: { id: ExchangeAdapter['id']; name: string }[] = [
  { id: 'coinbase', name: 'Coinbase' },
  { id: 'kraken', name: 'Kraken' },
]

export type ExchangeHealth = Record<ExchangeAdapter['id'], boolean | null>
