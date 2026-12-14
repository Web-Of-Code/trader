import type { BookLevel, OrderBook } from './types'

/**
 * Best `n` levels of one book side in a single pass, without sorting the whole map.
 * A full Coinbase BTC-USD book holds ~36k levels; this keeps only a small sorted window.
 */
export function topLevels(side: Map<number, number>, n: number, desc: boolean): BookLevel[] {
  const out: BookLevel[] = []
  for (const [price, size] of side) {
    if (out.length === n) {
      const worst = out[n - 1].price
      if (desc ? price <= worst : price >= worst) continue
      out.pop()
    }
    // Insert keeping order: best first.
    let i = out.length
    while (i > 0 && (desc ? out[i - 1].price < price : out[i - 1].price > price)) i--
    out.splice(i, 0, { price, size })
  }
  return out
}

/** Best price of a side, or undefined when empty. */
function best(side: Map<number, number>, desc: boolean): number | undefined {
  let b: number | undefined
  for (const p of side.keys()) if (b === undefined || (desc ? p > b : p < b)) b = p
  return b
}

/**
 * Best `n` non-empty price buckets of width `step`: bids round down, asks round up (a bucket never
 * shows a better price than its orders). Sums only levels within a window of buckets from the best
 * price; the window widens (x8) while it holds fewer than `n` buckets and levels lie outside it.
 */
export function groupedLevels(side: Map<number, number>, n: number, desc: boolean, step: number): BookLevel[] {
  const top = best(side, desc)
  if (top === undefined) return []
  const bucket = (p: number) => (desc ? Math.floor(p / step + 1e-9) : Math.ceil(p / step - 1e-9))
  const first = bucket(top)
  const decimals = Math.max(0, -Math.floor(Math.log10(step) + 1e-9) + 1)
  for (let window = n; ; window *= 8) {
    const sums = new Map<number, number>()
    let outside = 0
    for (const [price, size] of side) {
      const k = bucket(price)
      if (Math.abs(k - first) >= window) outside++
      else sums.set(k, (sums.get(k) ?? 0) + size)
    }
    if (sums.size < n && outside > 0) continue
    const keys = [...sums.keys()].sort((a, b) => (desc ? b - a : a - b)).slice(0, n)
    return keys.map((k) => ({ price: Number((k * step).toFixed(decimals)), size: sums.get(k)! }))
  }
}

/** Bid/ask maps kept up to date by an adapter; the top of book is computed only when read. */
export class LiveBook {
  readonly bids = new Map<number, number>()
  readonly asks = new Map<number, number>()
  private depth: number
  constructor(depth: number) {
    this.depth = depth
  }

  clear() {
    this.bids.clear()
    this.asks.clear()
  }

  set(side: 'bid' | 'ask', price: number, size: number) {
    const m = side === 'bid' ? this.bids : this.asks
    if (size === 0) m.delete(price)
    else m.set(price, size)
  }

  read = (step = 0): OrderBook => {
    if (!(step > 0)) {
      const bids = topLevels(this.bids, this.depth, true)
      const asks = topLevels(this.asks, this.depth, false)
      return { bids, asks, spread: bids.length && asks.length ? asks[0].price - bids[0].price : undefined }
    }
    const bb = best(this.bids, true)
    const ba = best(this.asks, false)
    return {
      bids: groupedLevels(this.bids, this.depth, true, step),
      asks: groupedLevels(this.asks, this.depth, false, step),
      spread: bb !== undefined && ba !== undefined ? ba - bb : undefined,
    }
  }
}
