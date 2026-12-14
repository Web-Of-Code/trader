// Soak test: runs the built app headless with all indicators on, sweeps the crosshair, switches
// symbol twice, and records main-thread and app counters to perf/results/<label>.json.
// Usage: npm run soak -- --label baseline [--minutes 10] [--symbol BTC-USD] [--tf 1m]
import { spawn, execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
)
const label = args.label ?? 'run'
const minutes = Number(args.minutes ?? 10)
const symbol = args.symbol ?? 'BTC-USD'
const tf = args.tf ?? '1m'
const PORT = 4173
const URL = `http://127.0.0.1:${PORT}/?perf=1`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const allOn = {
  sma20: { enabled: true, period: 20 },
  sma50: { enabled: true, period: 50 },
  sma200: { enabled: true, period: 200 },
  ema: { enabled: true, period: 21 },
  bb: { enabled: true, period: 20, mult: 2 },
  rsi: { enabled: true, period: 14 },
  macd: { enabled: true, fast: 12, slow: 26, signal: 9 },
}

// vite preview serves dist/ and reuses the dev proxy config for /api/kraken.
const preview = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['vite', 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
  stdio: 'ignore',
  shell: process.platform === 'win32',
})
const stopPreview = () => {
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${preview.pid} /T /F`, { stdio: 'ignore' })
    else preview.kill()
  } catch {
    /* already gone */
  }
}

for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(URL)).ok) break
  } catch {
    /* not up yet */
  }
  await sleep(500)
}

// Headed by default (real vsync and paint), placed on the tablet display; --headless 1 for no window.
const headless = args.headless === '1'
const browser = await chromium.launch({
  channel: 'chrome',
  headless,
  args: headless ? [] : ['--window-position=1920,0', '--window-size=1371,857'],
})
try {
  const page = await browser.newPage({ viewport: headless ? { width: 1371, height: 857 } : null })
  await page.addInitScript(
    ([s, t, ind]) => {
      if (sessionStorage.getItem('soak-init')) return
      sessionStorage.setItem('soak-init', '1')
      localStorage.setItem('trader.perf', '1')
      localStorage.setItem('trader.symbol', s)
      localStorage.setItem('trader.tf', t)
      localStorage.setItem('trader.indicators', ind)
    },
    [symbol, tf, JSON.stringify(allOn)],
  )
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))

  await page.goto(URL)
  await page.waitForSelector('[data-testid="feed-status"][data-state="open"]', { timeout: 60000 })
  await sleep(10000) // warm-up: history loaded, sockets settled
  await page.evaluate(() => window.__perf.reset())
  const m0 = await metrics()

  const box = await page.locator('main').boundingBox()
  const samples = []
  const end = Date.now() + minutes * 60000
  let nextSample = Date.now() + 30000
  let switched = 0
  while (Date.now() < end) {
    // Crosshair sweep across the chart, about one per second.
    const y = box.y + box.height * 0.4
    for (let k = 0; k <= 20; k++) await page.mouse.move(box.x + 20 + ((box.width - 100) * k) / 20, y)
    await sleep(500)
    // Two symbol switches at 1/3 and 2/3 of the run, to time history loads.
    const frac = 1 - (end - Date.now()) / (minutes * 60000)
    if (switched < 2 && frac > (switched + 1) / 3) {
      const target = switched === 0 ? 'ETH-USD' : symbol
      await page.locator(`[data-testid="watch-row"][data-symbol="${target}"]`).click()
      switched++
    }
    if (Date.now() >= nextSample) {
      nextSample += 30000
      const m = await metrics()
      samples.push({ t: Math.round((Date.now() - (end - minutes * 60000)) / 1000), heapMB: +(m.JSHeapUsedSize / 1048576).toFixed(1) })
    }
  }

  const m1 = await metrics()
  const p = await page.evaluate(() => window.__perf.totals())
  const sec = p.elapsedMs / 1000
  const perMin = (n) => +((n / sec) * 60).toFixed(1)
  let commit = ''
  try {
    commit = execSync('git rev-parse --short HEAD').toString().trim()
  } catch {
    /* not a repo */
  }
  const summary = {
    mainThreadBusyPct: +(((m1.TaskDuration - m0.TaskDuration) / sec) * 100).toFixed(1),
    scriptPct: +(((m1.ScriptDuration - m0.ScriptDuration) / sec) * 100).toFixed(1),
    layoutPlusStylePct: +((((m1.LayoutDuration - m0.LayoutDuration) + (m1.RecalcStyleDuration - m0.RecalcStyleDuration)) / sec) * 100).toFixed(1),
    fps: +(p.frames / sec).toFixed(1),
    slowFramesPerMin: perMin(p.slowFrames),
    longTasksPerMin: perMin(p.longTasks),
    longTaskMsPerMin: perMin(p.longTaskMs),
    wsMsgPerSec: +(p.wsMessages / sec).toFixed(1),
    wsKBPerSec: +(p.wsBytes / 1024 / sec).toFixed(1),
    reactCommitsPerSec: +(p.reactCommits / sec).toFixed(1),
    heapStartMB: +(m0.JSHeapUsedSize / 1048576).toFixed(1),
    heapEndMB: +(m1.JSHeapUsedSize / 1048576).toFixed(1),
    snapshotMs: p.snapshotMs,
  }
  const out = { label, date: new Date().toISOString(), commit, minutes, symbol, tf, summary, samples }
  fs.mkdirSync('perf/results', { recursive: true })
  const file = path.join('perf/results', `${label}.json`)
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n')
  console.log(file)
  console.log(JSON.stringify(summary, null, 2))
} finally {
  await browser.close()
  stopPreview()
}
