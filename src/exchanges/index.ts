import { coinbase } from './coinbase'
import { kraken } from './kraken'
import type { ExchangeHealth } from './meta'
import type { ExchangeAdapter } from './types'

export * from './types'

/** Coinbase is primary, Kraken is the fallback. */
export const exchanges: ExchangeAdapter[] = [coinbase, kraken]

export type { ExchangeHealth } from './meta'

/** Pings every exchange in parallel. */
export async function checkExchanges(): Promise<ExchangeHealth> {
  const results = await Promise.all(exchanges.map((e) => e.ping()))
  return Object.fromEntries(exchanges.map((e, i) => [e.id, results[i]])) as ExchangeHealth
}
