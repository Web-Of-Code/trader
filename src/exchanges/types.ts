export type Timeframe = '1m' | '5m' | '15m' | '1h' | '4h' | '1D'

export const TIMEFRAMES: Timeframe[] = ['1m', '5m', '15m', '1h', '4h', '1D']

/** Candle time is unix seconds (UTC) of the candle open. */
export interface Candle {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface BookLevel {
  price: number
  size: number
}

export interface OrderBook {
  bids: BookLevel[] // best (highest) first
  asks: BookLevel[] // best (lowest) first
  /** Raw best ask minus best bid; kept exact when levels are grouped. */
  spread?: number
}

export interface Trade {
  id: string
  time: number // unix seconds
  price: number
  size: number
  side: 'buy' | 'sell'
}

export interface Ticker {
  price: number
  open24h: number
  volume24h: number
}

export interface MarketSymbol {
  /** App-wide id, e.g. "BTC-USD". Each adapter maps it to its own native format. */
  id: string
  base: string
  quote: string
}

export type Unsubscribe = () => void

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed'

export interface CandleRange {
  /** Fetch candles with time strictly before this unix-seconds value. Omit for the latest. */
  before?: number
  limit?: number
}

/**
 * Every exchange sits behind this interface so the UI never knows which one is in use.
 * Implemented in Phase 1 (candles) and Phase 4 (order book, trades, tickers).
 */
export interface ExchangeAdapter {
  readonly id: 'coinbase' | 'kraken'
  readonly name: string

  /** Resolves true when the public REST API answers. Never throws. */
  ping(): Promise<boolean>

  getSymbols(): Promise<MarketSymbol[]>
  getCandles(symbol: string, tf: Timeframe, range?: CandleRange): Promise<Candle[]>

  subscribeCandles(
    symbol: string,
    tf: Timeframe,
    onCandle: (c: Candle) => void,
    onState?: (s: ConnectionState) => void,
  ): Unsubscribe
  subscribeOrderBook(
    symbol: string,
    /**
     * Called on every book change with a reader; call `read()` only when the UI needs the top of
     * book. `read(step)` groups levels into price buckets of `step` (0 = no grouping).
     */
    onChange: (read: (step?: number) => OrderBook) => void,
    onState?: (s: ConnectionState) => void,
  ): Unsubscribe
  subscribeTrades(
    symbol: string,
    onTrade: (t: Trade) => void,
    onState?: (s: ConnectionState) => void,
  ): Unsubscribe
  subscribeTickers(
    symbols: string[],
    onTicker: (symbol: string, t: Ticker) => void,
    onState?: (s: ConnectionState) => void,
  ): Unsubscribe
}
