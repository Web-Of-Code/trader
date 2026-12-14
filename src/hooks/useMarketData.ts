import { useEffect, useRef, useState } from 'react'
import { subscribeOrderBook, subscribeTickers, subscribeTrades } from '../engine/client'
import type { PanelStatus } from '../exchanges/panels'
import type { OrderBook, Ticker, Trade } from '../exchanges/types'

const MAX_TRADES = 50
/** How long the page must stay hidden before high-volume panels unsubscribe. */
const HIDDEN_GRACE_MS = 30000

/**
 * False once the page has been hidden (minimised, background tab) for HIDDEN_GRACE_MS;
 * true again as soon as it is visible. The grace keeps a quick alt-tab from dropping sockets.
 */
export function usePageActive(): boolean {
  const [active, setActive] = useState(() => document.visibilityState !== 'hidden')
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onChange = () => {
      clearTimeout(timer)
      if (document.visibilityState === 'hidden') timer = setTimeout(() => setActive(false), HIDDEN_GRACE_MS)
      else setActive(true)
    }
    document.addEventListener('visibilitychange', onChange)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onChange)
    }
  }, [])
  return active
}

/**
 * Latest order book for a symbol. The data-engine worker keeps the maps and sends the top of book
 * at most 4 times a second, grouped into `step`-wide price buckets (0 = none). One subscription,
 * closed on symbol change/unmount.
 */
export function useOrderBook(symbol: string, enabled = true, step = 0) {
  const [book, setBook] = useState<OrderBook | null>(null)
  const [status, setStatus] = useState<PanelStatus | null>(null)
  const stepRef = useRef(step)
  const subRef = useRef<ReturnType<typeof subscribeOrderBook> | null>(null)

  useEffect(() => {
    setBook(null)
    if (!enabled) return
    const sub = subscribeOrderBook(symbol, stepRef.current, {
      onData: setBook,
      onStatus: setStatus,
      onReset: () => setBook(null),
    })
    subRef.current = sub
    return () => {
      subRef.current = null
      sub.stop()
    }
  }, [symbol, enabled])

  // Changing the grouping keeps the subscription; the worker resends at the new step.
  useEffect(() => {
    if (stepRef.current === step) return
    stepRef.current = step
    subRef.current?.setStep(step)
  }, [step])

  return { book, status }
}

/** Newest-first recent trades for a symbol (worker de-duplicates and batches every 250 ms). */
export function useTrades(symbol: string, enabled = true) {
  const [trades, setTrades] = useState<Trade[]>([])
  const [status, setStatus] = useState<PanelStatus | null>(null)

  useEffect(() => {
    setTrades([])
    if (!enabled) return
    return subscribeTrades(symbol, {
      onData: (batch) => setTrades((prev) => [...batch.reverse(), ...prev].slice(0, MAX_TRADES)),
      onStatus: setStatus,
      onReset: () => setTrades([]),
    })
  }, [symbol, enabled])

  return { trades, status }
}

/** Live tickers for a set of symbols (worker batches every 250 ms). */
export function useTickers(symbols: string[]) {
  const [tickers, setTickers] = useState<Record<string, Ticker>>({})
  const key = symbols.join(',')

  useEffect(() => {
    if (!key) return
    return subscribeTickers(key.split(','), {
      onData: (batch) => setTickers((prev) => ({ ...prev, ...batch })),
      onStatus: () => {},
    })
  }, [key])

  return tickers
}
