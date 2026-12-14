export interface PeriodInd {
  enabled: boolean
  period: number
}
export interface IndicatorConfig {
  sma20: PeriodInd
  sma50: PeriodInd
  sma200: PeriodInd
  ema: PeriodInd
  bb: PeriodInd & { mult: number }
  rsi: PeriodInd
  macd: { enabled: boolean; fast: number; slow: number; signal: number }
}

export const DEFAULT_CONFIG: IndicatorConfig = {
  sma20: { enabled: false, period: 20 },
  sma50: { enabled: false, period: 50 },
  sma200: { enabled: false, period: 200 },
  ema: { enabled: false, period: 21 },
  bb: { enabled: false, period: 20, mult: 2 },
  rsi: { enabled: false, period: 14 },
  macd: { enabled: false, fast: 12, slow: 26, signal: 9 },
}

const KEY = 'trader.indicators'

export function loadConfig(): IndicatorConfig {
  const out = structuredClone(DEFAULT_CONFIG) as unknown as Record<string, Record<string, unknown>>
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (raw && typeof raw === 'object') {
      for (const k of Object.keys(out)) {
        for (const f of Object.keys(out[k])) {
          const v = raw?.[k]?.[f]
          if (typeof v === typeof out[k][f]) out[k][f] = v
        }
      }
    }
  } catch {
    /* corrupt or unavailable: use defaults */
  }
  return out as unknown as IndicatorConfig
}

export function saveConfig(c: IndicatorConfig) {
  try {
    localStorage.setItem(KEY, JSON.stringify(c))
  } catch {
    /* storage unavailable */
  }
}
