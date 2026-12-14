import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type SeriesType,
  type UTCTimestamp,
} from 'lightweight-charts'
import { Maximize2 } from 'lucide-react'
import { memo, useEffect, useRef, useState } from 'react'
import { startFeed } from '../engine/client'
import type { FeedStatus } from '../exchanges/feed'
import type { Candle, Timeframe } from '../exchanges'
import type { Series } from '../indicators/calc'
import { bbCalc, emaCalc, macdCalc, rsiCalc, smaCalc, type IncCalc } from '../indicators/incremental'
import type { IndicatorConfig } from '../indicators/config'
import { attachInteraction } from '../drawings/interaction'
import { DrawingsPrimitive } from '../drawings/primitive'
import { hitBody, shapeOf, type Ctx } from '../drawings/coords'
import { chartHandle } from '../bridge/chartHandle'
import { perfSnapshot } from '../perf/perf'
import type { DrawingStore } from '../drawings/store'
import type { Tool } from '../drawings/types'

const UP = '#26a69a'
const DOWN = '#ef5350'
const VISIBLE_BARS = 120
const LOAD_MORE_THRESHOLD = 30
const FLUSH_FALLBACK_MS = 250

interface Props {
  symbol: string
  tf: Timeframe
  onStatus: (s: FeedStatus) => void
  indicators: IndicatorConfig
  store: DrawingStore
  claudeStore: DrawingStore
  claudeVisible: boolean
  tool: Tool
  onToolChange: (t: Tool) => void
}

const TF_SECONDS: Record<string, number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1D': 86400 }

interface Editing {
  id: string
  x: number
  y: number
  value: string
  isNew: boolean
}

interface IndSeries {
  key: string
  api: ISeriesApi<SeriesType>
}
interface IndGroup {
  calc: IncCalc
  series: IndSeries[]
}

/** One chart point; MACD histogram bars are coloured by sign and momentum. */
function point(time: number, vals: Series, key: string, i: number) {
  const v = vals[i] as number
  if (key === 'hist') {
    const prev = i > 0 ? vals[i - 1] : null
    const rising = prev === null || v >= prev
    const color = v >= 0 ? (rising ? '#26a69a' : '#b2dfdb') : rising ? '#ffcdd2' : '#ef5350'
    return { time: time as UTCTimestamp, value: v, color }
  }
  return { time: time as UTCTimestamp, value: v }
}

function toBar(c: Candle) {
  return { time: c.time as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close }
}
function toVol(c: Candle) {
  return { time: c.time as UTCTimestamp, value: c.volume, color: c.close >= c.open ? UP + '80' : DOWN + '80' }
}

/** Enough decimals that the smallest tick is meaningful for the price level. */
function precisionFor(price: number) {
  if (price >= 1000) return 2
  if (price >= 1) return 3
  if (price >= 0.01) return 5
  return 8
}

// Number formatters are costly to create; cache one per precision.
const formatters = new Map<number, Intl.NumberFormat>()
const fmt = (n: number, p: number) => {
  let f = formatters.get(p)
  if (!f) formatters.set(p, (f = new Intl.NumberFormat(undefined, { minimumFractionDigits: p, maximumFractionDigits: p })))
  return f.format(n)
}
const volFmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })

export default memo(Chart)

function Chart({ symbol, tf, onStatus, indicators, store, claudeStore, claudeVisible, tool, onToolChange }: Props) {
  const claudePrim = useRef<DrawingsPrimitive | null>(null)
  const exchangeRef = useRef<string | null>(null)
  const toolRef = useRef(tool)
  toolRef.current = tool
  const onToolRef = useRef(onToolChange)
  onToolRef.current = onToolChange
  const tfRef = useRef(tf)
  tfRef.current = tf
  const drawCtx = useRef<Ctx | null>(null)
  const drawPrim = useRef<DrawingsPrimitive | null>(null)
  const [editing, setEditing] = useState<Editing | null>(null)
  const editRef = useRef<HTMLInputElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const candleSeries = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const volumeSeries = useRef<ISeriesApi<'Histogram'> | null>(null)
  const dataRef = useRef<Candle[]>([])
  /** Closes kept in step with dataRef so indicator updates never re-map the history. */
  const closesRef = useRef<number[]>([])
  /** Lowest bar index changed since the last frame; Infinity when nothing is pending. */
  const dirtyFrom = useRef(Infinity)
  const rafId = useRef(0)
  /** Fallback when animation frames are paused but the page still shows (some embedded views). */
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const flushRef = useRef<() => void>(() => {})
  const precisionRef = useRef(2)
  // Legend is written straight to the DOM: no React render per trade or mouse move.
  const legendRef = useRef<HTMLSpanElement>(null)
  const legendParts = useRef<(HTMLSpanElement | null)[]>([])
  const hovering = useRef(false)
  const showLegend = useRef((c: Candle | null) => {
    const el = legendRef.current
    if (!el) return
    el.style.visibility = c ? 'visible' : 'hidden'
    if (!c) return
    const p = precisionRef.current
    el.className = `flex gap-2 tabular-nums ${c.close >= c.open ? 'text-up' : 'text-down'}`
    const text = [`O ${fmt(c.open, p)}`, `H ${fmt(c.high, p)}`, `L ${fmt(c.low, p)}`, `C ${fmt(c.close, p)}`, `Vol ${volFmt.format(c.volume)}`]
    legendParts.current.forEach((s, i) => {
      if (s && s.textContent !== text[i]) s.textContent = text[i]
    })
  }).current
  const onStatusRef = useRef(onStatus)
  onStatusRef.current = onStatus
  const feedRef = useRef<ReturnType<typeof startFeed> | null>(null)
  const loadingOlder = useRef(false)
  const exhausted = useRef(false)
  const indGroups = useRef<IndGroup[]>([])
  const indicatorsRef = useRef(indicators)
  indicatorsRef.current = indicators
  // Assigned inside the chart-creation effect, called from the other effects.
  const refreshInd = useRef<(from: number) => void>(() => {})
  const rebuildInd = useRef<() => void>(() => {})

  // Create the chart once; autoSize handles container resizes.
  useEffect(() => {
    const el = containerRef.current!
    const chart = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: '#131722' },
        textColor: '#d1d4dc',
        attributionLogo: true, // keep the TradingView attribution
      },
      grid: { vertLines: { color: '#1e222d' }, horzLines: { color: '#1e222d' } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: '#2a2e39' },
      timeScale: { borderColor: '#2a2e39', timeVisible: true, secondsVisible: false, rightOffset: 5 },
    })
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: UP,
      downColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
      borderVisible: false,
    })
    const volume = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      lastValueVisible: false,
      priceLineVisible: false,
    })
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } })
    candles.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.22 } })
    chartRef.current = chart
    candleSeries.current = candles
    volumeSeries.current = volume

    chart.subscribeCrosshairMove((p) => {
      const bar = p.time !== undefined ? (p.seriesData.get(candles) as Candle | undefined) : undefined
      hovering.current = !!bar
      if (bar) {
        const vol = p.seriesData.get(volume) as { value?: number } | undefined
        showLegend({ ...bar, time: p.time as number, volume: vol?.value ?? 0 })
      } else showLegend(dataRef.current[dataRef.current.length - 1] ?? null)
    })

    chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      if (!range || range.from > LOAD_MORE_THRESHOLD) return
      void loadOlder()
    })

    /** Recompute indicators from bar index `from` (0 = full rebuild with setData). */
    const refresh = (from: number) => {
      const data = dataRef.current
      const closes = closesRef.current
      for (const g of indGroups.current) {
        g.calc.run(closes, from)
        for (const s of g.series) {
          const vals = g.calc.out[s.key]
          if (from > 0) {
            for (let i = from; i < data.length; i++) {
              if (vals[i] !== null) s.api.update(point(data[i].time, vals, s.key, i) as never)
            }
          } else {
            const pts = []
            for (let i = 0; i < data.length; i++) if (vals[i] !== null) pts.push(point(data[i].time, vals, s.key, i))
            s.api.setData(pts as never)
          }
        }
      }
    }
    refreshInd.current = refresh

    /** Applies every bar changed since the last frame in one pass (bursts of trades = one update). */
    const flush = () => {
      cancelAnimationFrame(rafId.current)
      clearTimeout(flushTimer.current)
      rafId.current = 0
      flushTimer.current = undefined
      const from = dirtyFrom.current
      dirtyFrom.current = Infinity
      const data = dataRef.current
      if (from === Infinity || from >= data.length) return
      for (let i = from; i < data.length; i++) {
        candles.update(toBar(data[i]))
        volume.update(toVol(data[i]))
      }
      refresh(Math.max(1, from))
      if (!hovering.current) showLegend(data[data.length - 1])
    }
    flushRef.current = flush

    const rebuild = () => {
      for (const g of indGroups.current) for (const s of g.series) chart.removeSeries(s.api)
      indGroups.current = []
      const cfg = indicatorsRef.current
      let pane = 0
      const line = (color: string, extra: object = {}, p = 0) =>
        chart.addSeries(
          LineSeries,
          { color, lineWidth: 1, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, ...extra },
          p,
        ) as ISeriesApi<SeriesType>
      const add = (calc: IncCalc, series: IndSeries[]) => indGroups.current.push({ calc, series })

      const smas = [
        ['sma20', '#f7c948'],
        ['sma50', '#2962ff'],
        ['sma200', '#e040fb'],
      ] as const
      for (const [k, color] of smas) {
        const c = cfg[k]
        if (c.enabled) add(smaCalc(c.period), [{ key: 'v', api: line(color) }])
      }
      if (cfg.ema.enabled) {
        const c = cfg.ema
        add(emaCalc(c.period), [{ key: 'v', api: line('#ff9800') }])
      }
      if (cfg.bb.enabled) {
        const c = cfg.bb
        add(
          bbCalc(c.period, c.mult),
          [
            { key: 'upper', api: line('#4fc3f7') },
            { key: 'mid', api: line('#4fc3f7', { lineStyle: LineStyle.Dashed }) },
            { key: 'lower', api: line('#4fc3f7') },
          ],
        )
      }
      if (cfg.rsi.enabled) {
        pane++
        const c = cfg.rsi
        const api = line(
          '#b39ddb',
          { lastValueVisible: true, lineWidth: 2, priceFormat: { type: 'price', precision: 2, minMove: 0.01 } },
          pane,
        )
        for (const price of [70, 30]) {
          api.createPriceLine({ price, color: '#787b86', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: '' })
        }
        add(rsiCalc(c.period), [{ key: 'v', api }])
      }
      if (cfg.macd.enabled) {
        pane++
        const c = cfg.macd
        const hist = chart.addSeries(
          HistogramSeries,
          { lastValueVisible: false, priceLineVisible: false, priceFormat: { type: 'price', precision: 4, minMove: 0.0001 } },
          pane,
        ) as ISeriesApi<SeriesType>
        add(
          macdCalc(c.fast, c.slow, c.signal),
          [
            { key: 'hist', api: hist },
            { key: 'line', api: line('#2962ff', {}, pane) },
            { key: 'signal', api: line('#ff6d00', {}, pane) },
          ],
        )
      }
      const panes = chart.panes()
      panes.forEach((p, i) => p.setStretchFactor(i === 0 ? (panes.length > 1 ? 3 : 1) : 1))
      refresh(0)
    }
    rebuildInd.current = rebuild

    const loadOlder = async () => {
      const feed = feedRef.current
      const oldest = dataRef.current[0]
      if (!feed || !oldest || loadingOlder.current || exhausted.current) return
      loadingOlder.current = true
      try {
        const older = await feed.loadOlder(oldest.time)
        // Ignore if the feed changed (symbol/timeframe switch) while loading.
        if (feedRef.current !== feed) return
        const known = dataRef.current[0]?.time ?? Infinity
        const fresh = older.filter((c) => c.time < known)
        if (fresh.length === 0) {
          exhausted.current = true
          return
        }
        const range = chart.timeScale().getVisibleLogicalRange()
        dataRef.current = [...fresh, ...dataRef.current]
        closesRef.current = dataRef.current.map((c) => c.close)
        dirtyFrom.current = Infinity // setData below covers any pending live bar
        candles.setData(dataRef.current.map(toBar))
        volume.setData(dataRef.current.map(toVol))
        refresh(0)
        // Prepending shifts logical indices; keep the same bars on screen.
        if (range) chart.timeScale().setVisibleLogicalRange({ from: range.from + fresh.length, to: range.to + fresh.length })
      } catch {
        /* transient; the next scroll retries */
      } finally {
        loadingOlder.current = false
      }
    }

    // Drawing tools: a series primitive plus mouse interaction on the container.
    const ctx: Ctx = {
      chart,
      series: candles,
      getData: () => dataRef.current,
      barSec: () => TF_SECONDS[tfRef.current] ?? 3600,
    }
    const prim = new DrawingsPrimitive(ctx, store)
    candles.attachPrimitive(prim)
    drawCtx.current = ctx
    drawPrim.current = prim
    const unsub = store.subscribe(() => prim.update())

    // Claude layer: separate store and primitive. The user can select a Claude drawing (to delete it)
    // but never move or edit it, and it is never part of the user's undo/redo or "clear all".
    const cPrim = new DrawingsPrimitive(ctx, claudeStore, true)
    candles.attachPrimitive(cPrim)
    claudePrim.current = cPrim
    const unsubClaude = claudeStore.subscribe(() => cPrim.update())
    const onClaudePick = (e: MouseEvent) => {
      if (e.button !== 0 || !cPrim.visible || toolRef.current !== 'select') return
      // The user's interaction ran first; a non-null user selection means it claimed the click.
      if (store.selectedId !== null || store.draft) {
        claudeStore.select(null)
        return
      }
      const r = el.getBoundingClientRect()
      const p = { x: e.clientX - r.left, y: e.clientY - r.top }
      let hit: string | null = null
      if (p.x >= 0 && p.y >= 0 && p.x < chart.timeScale().width() && p.y < (chart.panes()[0]?.getHeight() ?? 0)) {
        const list = claudeStore.drawings
        for (let i = list.length - 1; i >= 0; i--) {
          const sh = shapeOf(ctx, list[i], chart.timeScale().width(), cPrim.textWidths.get(list[i].id) ?? 0)
          if (sh && hitBody(sh, list[i], p)) {
            hit = list[i].id
            break
          }
        }
      }
      claudeStore.select(hit)
    }

    chartHandle.getCandles = () => dataRef.current
    chartHandle.getExchange = () => exchangeRef.current
    chartHandle.getVisibleRange = () => {
      const r = chart.timeScale().getVisibleLogicalRange()
      const d = dataRef.current
      if (!r || d.length === 0) return null
      const at = (i: number) => d[Math.max(0, Math.min(d.length - 1, Math.round(i)))].time
      return { from: at(r.from), to: at(r.to) }
    }
    const detach = attachInteraction({
      ctx,
      container: el,
      store,
      primitive: prim,
      getTool: () => toolRef.current,
      setTool: (t) => onToolRef.current(t),
      onEditText: (id) => {
        const d = store.get(id)
        if (!d) return
        // Defer so the opening click does not immediately blur the input.
        setTimeout(() => {
          const s = shapeOf(ctx, d, 0, prim.textWidths.get(id) ?? 0)
          if (s) setEditing({ id, x: s.pts[0].x, y: s.pts[0].y, value: d.label, isNew: d.label === 'Text' })
        }, 0)
      },
    })

    el.addEventListener('mousedown', onClaudePick, true)
    return () => {
      cancelAnimationFrame(rafId.current)
      clearTimeout(flushTimer.current)
      rafId.current = 0
      el.removeEventListener('mousedown', onClaudePick, true)
      unsubClaude()
      claudePrim.current = null
      chartHandle.getCandles = () => []
      chartHandle.getVisibleRange = () => null
      chartHandle.getExchange = () => null
      detach()
      unsub()
      indGroups.current = []
      chart.remove()
      chartRef.current = candleSeries.current = volumeSeries.current = null
      drawCtx.current = null
      drawPrim.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Drawings are saved per symbol.
  useEffect(() => {
    store.load(symbol)
    claudeStore.load(symbol)
    setEditing(null)
  }, [symbol, store, claudeStore])

  useEffect(() => {
    const p = claudePrim.current
    if (!p) return
    p.visible = claudeVisible
    p.update()
    if (!claudeVisible) claudeStore.select(null)
  }, [claudeVisible, claudeStore])

  useEffect(() => {
    if (editing) editRef.current?.focus()
    if (editing) editRef.current?.select()
  }, [editing?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const commitEdit = (save: boolean) => {
    const e = editing
    setEditing(null)
    if (!e || !save) return
    const label = e.value.trim() || 'Text'
    const d = store.get(e.id)
    if (!d || d.label === label) return
    if (!e.isNew) store.checkpoint()
    store.patch(e.id, (x) => ({ ...x, label }))
  }

  // One feed per (symbol, timeframe); cleanup guarantees a single live subscription.
  useEffect(() => {
    const candles = candleSeries.current!
    const volume = volumeSeries.current!
    const chart = chartRef.current!
    dataRef.current = []
    closesRef.current = []
    dirtyFrom.current = Infinity
    cancelAnimationFrame(rafId.current)
    clearTimeout(flushTimer.current)
    rafId.current = 0
    loadingOlder.current = false
    exhausted.current = false
    candles.setData([])
    volume.setData([])
    refreshInd.current(0)
    showLegend(null)

    const feedStart = performance.now()
    let firstPaint = false
    const feed = startFeed(symbol, tf, {
      onStatus: (s) => {
        exchangeRef.current = s.exchange ?? null
        onStatusRef.current(s)
      },
      onSnapshot: (data, _ex, refresh) => {
        if (!firstPaint) {
          firstPaint = true
          perfSnapshot(performance.now() - feedStart)
        }
        // A refresh replaces a cached paint with cached + gap: keep the view, follow the live edge.
        const ts = chart.timeScale()
        const atLiveEdge = refresh && dataRef.current.length > 0 && ts.scrollPosition() > -3
        dataRef.current = data
        closesRef.current = data.map((c) => c.close)
        dirtyFrom.current = Infinity
        const p = precisionFor(data[data.length - 1].close)
        precisionRef.current = p
        candles.applyOptions({ priceFormat: { type: 'price', precision: p, minMove: 10 ** -p } })
        candles.setData(data.map(toBar))
        volume.setData(data.map(toVol))
        refreshInd.current(0)
        const n = data.length
        if (refresh) {
          if (atLiveEdge) ts.scrollToRealTime()
        } else {
          chart.priceScale('right').applyOptions({ autoScale: true })
          ts.setVisibleLogicalRange({ from: Math.max(0, n - VISIBLE_BARS), to: n + 5 })
        }
        if (!hovering.current) showLegend(data[n - 1])
      },
      onCandle: (c) => {
        const arr = dataRef.current
        const last = arr[arr.length - 1]
        if (!last || c.time < last.time) return
        if (c.time === last.time) {
          arr[arr.length - 1] = c
          closesRef.current[arr.length - 1] = c.close
        } else {
          arr.push(c)
          closesRef.current.push(c.close)
        }
        // Chart work happens once per frame, however many trades arrive in between.
        dirtyFrom.current = Math.min(dirtyFrom.current, arr.length - 1)
        if (!rafId.current) {
          rafId.current = requestAnimationFrame(() => flushRef.current())
          flushTimer.current = setTimeout(() => flushRef.current(), FLUSH_FALLBACK_MS)
        }
      },
    })
    feedRef.current = feed
    return () => {
      feed.stop()
      cancelAnimationFrame(rafId.current)
      clearTimeout(flushTimer.current)
      rafId.current = 0
      if (feedRef.current === feed) feedRef.current = null
    }
  }, [symbol, tf, showLegend])

  // Rebuild indicator series when the config changes (also runs once after the chart exists).
  useEffect(() => {
    rebuildInd.current()
  }, [indicators])

  const fit = () => {
    const chart = chartRef.current
    if (!chart) return
    chart.priceScale('right').applyOptions({ autoScale: true })
    chart.timeScale().fitContent()
  }

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="absolute inset-0" />
      <div className="pointer-events-none absolute left-3 top-2 z-10 flex items-center gap-3 text-xs">
        <span className="font-semibold text-text">
          {symbol} · {tf}
        </span>
        <span ref={legendRef} style={{ visibility: 'hidden' }} className="flex gap-2 tabular-nums">
          {[0, 1, 2, 3].map((i) => (
            <span key={i} ref={(el) => void (legendParts.current[i] = el)} />
          ))}
          <span ref={(el) => void (legendParts.current[4] = el)} className="text-muted" />
        </span>
      </div>
      {editing && (
        <input
          ref={editRef}
          value={editing.value}
          onChange={(e) => setEditing({ ...editing, value: e.target.value })}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter') commitEdit(true)
            if (e.key === 'Escape') commitEdit(false)
          }}
          onBlur={() => commitEdit(true)}
          style={{ left: editing.x - 4, top: editing.y - 11 }}
          className="absolute z-20 h-[22px] w-40 rounded border border-accent bg-panel px-1 text-xs text-text outline-none"
        />
      )}
      <button
        onClick={fit}
        title="Auto-fit"
        className="absolute bottom-9 left-3 z-10 flex size-7 items-center justify-center rounded bg-panel/80 text-muted hover:text-text"
      >
        <Maximize2 className="size-4" />
      </button>
    </div>
  )
}
