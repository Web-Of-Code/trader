/** E2E smoke test: acts as an MCP client against bridge/mcp.ts. Needs the app open in a browser. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const client = new Client({ name: 'e2e', version: '0.0.0' })
// TRADER_MCP_EXE + TRADER_MCP_SCRIPT test the installed app's MCP server instead of the project one.
const exe = process.env.TRADER_MCP_EXE
const transport = exe
  ? new StdioClientTransport({ command: exe, args: [process.env.TRADER_MCP_SCRIPT ?? ''], env: { ...(process.env as Record<string, string>), ELECTRON_RUN_AS_NODE: '1' } })
  : new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'bridge/mcp.ts'] })
await client.connect(transport)

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
  const t = r.content[0].text
  if (r.isError) throw new Error(`${name}: ${t}`)
  return JSON.parse(t)
}

console.log('tools:', (await client.listTools()).tools.map((t) => t.name).join(', '))
const st = await call('get_chart_state')
console.log('state:', st.symbol, st.timeframe, st.exchange, 'candles', st.candleCount)
await call('clear_claude_drawings')
const lv = await call('find_levels', { max_levels: 4 })
console.log('levels:', lv.levels.map((l: { kind: string; price: number; touches: number }) => `${l.kind} ${l.price.toFixed(2)} x${l.touches}`).join(' | '))
for (const l of lv.levels) {
  await call('draw_horizontal', { price: l.price, label: `${l.kind === 'support' ? 'S' : 'R'} x${l.touches}` })
}
const rsi = await call('get_indicators', { name: 'rsi', tail: 1 })
console.log('rsi:', JSON.stringify(rsi.rsi))
const sw = await call('find_swings', { limit: 2 })
console.log('swings:', JSON.stringify(sw.swings))
const list = await call('list_drawings')
console.log('claude drawings:', list.drawings.length)
await client.close()
