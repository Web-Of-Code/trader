import type { Candle } from '../exchanges'

/** Read-only window into the live chart, filled in by Chart.tsx for the bridge client. */
export const chartHandle = {
  getCandles: (): Candle[] => [],
  getVisibleRange: (): { from: number; to: number } | null => null,
  getExchange: (): string | null => null,
}
