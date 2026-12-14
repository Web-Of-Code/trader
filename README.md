# Trader

A local charting terminal on free public market data. No trading.

**Download:** [latest release](https://github.com/Web-Of-Code/trader/releases/latest) · **Platform:** Windows · **Licence:** MIT · **More apps:** [Web of Code](https://github.com/Web-Of-Code)

> Market data only. This app does not trade and is not financial advice.

> The Windows builds are not code-signed yet. If SmartScreen warns, choose **More info**, then **Run anyway**.

Local TradingView-style crypto charting terminal. Live candles, indicators, drawing tools, watchlist, order book, trades feed, plus a bridge so Claude can read the chart and draw on it. Free public data only: Coinbase (primary), Kraken (automatic fallback). No trading, no API keys.

Stack: Vite, React 19, TypeScript, Tailwind 4, lightweight-charts v5.

## Start

```bash
npm install
npm run dev
```

Open the printed URL (usually http://localhost:5173). In a plain browser, use `npm run dev`: the Kraken fallback needs the `/api/kraken` dev proxy. The desktop app (below) has its own proxy.

Other scripts: `npm run build` (type-check + bundle), `npm run lint`, `npm run app` (build and run the Electron app without installing), `npm run dist` (build the Windows installer).

## Windows desktop app

Build the installer (about 108 MB) with `npm run dist`. It writes `release/Trader Setup.exe`. Run it, pick an install folder (default `%LOCALAPPDATA%\Programs\Trader`), and it adds a Start menu entry and a desktop shortcut named Trader.

The installer is unsigned (no code-signing certificate). Windows SmartScreen shows "Windows protected your PC": click **More info**, then **Run anyway**.

The app serves the built chart from its own `app://trader` scheme (no local web server), proxies Kraken itself, and runs the Claude bridge on `127.0.0.1:8787`. Only one copy runs at a time. Settings and drawings live in the app's own storage, separate from the browser at `localhost:5173`. Versions before O4 served the app on `127.0.0.1:17878`; on first start the app copies that storage over once.

Claude Code with the installed app: in the app choose **Help > Copy Claude Code MCP setup command**, paste it into a terminal once, then restart Claude Code. It looks like:

```bash
claude mcp add trader-chart -- node "C:\Users\<you>\AppData\Local\Programs\Trader\resources\mcp\mcp.mjs"
```

It runs on Node.js (must be on PATH), so installing an app update never stops a running MCP server. Without Node, the dialog also shows a fallback that runs on `Trader.exe`; with that one, close Claude Code sessions before updating the app.

The repo no longer ships a project `.mcp.json`; the installed registration is the intended setup. The dev-only steps below (`npm run dev`) would need you to register `npx tsx bridge/mcp.ts` yourself. Smoke-test the installed MCP with `TRADER_MCP_EXE=node TRADER_MCP_SCRIPT=<mcp.mjs> npm run e2e`.

## Using the app

- Header: symbol picker, timeframes (1m 5m 15m 1h 4h 1D), indicators menu, feed status.
- Left rail: select, trend line, horizontal, vertical, fib, rectangle, text, undo, redo, delete, clear all, show/hide Claude layer.
- Keys: `Del` delete, `Esc` cancel, `Ctrl+Z` undo, `Ctrl+Y` redo.
- Right column: watchlist, order book, recent trades. Drag the splitters to resize, use the chevrons to collapse.
- Drawings are saved per symbol in localStorage.

## Claude bridge (optional)

Lets Claude Code read your live chart and draw support/resistance, trend lines, fibs and zones in a separate violet, dashed "Claude" layer.

1. Run `npm run dev` and keep the chart open in a browser. The header shows "Claude (n)" with a green dot when the bridge is connected.
2. Register the MCP server yourself, e.g. `claude mcp add trader-chart -- npx tsx bridge/mcp.ts` (run in this folder; `.mcp.json` was removed in favor of the installed app). The bridge starts itself; `npm run bridge` starts it by hand. It listens on `127.0.0.1:8787` only (the browser client is hard-wired to that port).
3. Ask, for example: "Find support and resistance on my chart and draw them."
4. Smoke test without Claude: `npm run e2e`.

Tools: `get_chart_state`, `get_candles`, `get_indicators`, `find_swings`, `find_levels`, `draw_horizontal`, `draw_trendline`, `draw_fib`, `draw_zone`, `annotate`, `list_drawings`, `clear_claude_drawings`.

Claude drawings can be selected and deleted by you, not moved. They are not touched by your undo/redo or "clear all".

## Known limits

- The bridge serves one browser tab at a time; the newest tab takes over. Reload an older tab to reclaim.
- Kraken history is capped at 720 candles per timeframe.
- Kraken proxy exists in `npm run dev` and in the desktop app, not in `vite preview` or a plain static host.
- Watchlist symbols Kraken does not list show no price while on fallback.
- No touch input. Fib lines do not extend past their two points.
