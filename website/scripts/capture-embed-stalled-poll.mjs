/**
 * Screenshots + assertions for a ChatEmbed whose poll keeps failing after a
 * page was shown, on the isolated entry website/capture/embed-stalled-poll.html
 * (the real ChatEmbed, gateway-free).
 *
 * The first slot read answers with a RUNNING turn; every later read is a 503.
 * After the stall window the header must stop reading "streaming" and the
 * connection-lost notice must show; the failing poll must have backed off.
 *
 * Usage:
 *   npx vite --host 127.0.0.1 --port 6813 --strictPort   # in another shell
 *   node scripts/capture-embed-stalled-poll.mjs http://127.0.0.1:6813 <out-dir> [label]
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'

const BASE = process.argv[2] || 'http://127.0.0.1:6813'
const OUT = process.argv[3] || '../temp-screenshots/embed-stalled-poll'
const LABEL = process.argv[4] || 'after'
const ASSERT = LABEL === 'after'
mkdirSync(OUT, { recursive: true })

const PAGE = {
  messages: [
    { role: 'user', content: 'Summarize the last deploy and list any failed steps.', cls: '', ts: '2026-10-13T17:00:00Z' },
    { role: 'streaming', content: 'The deploy ran four steps. Build and upload finished; the', cls: '', ts: '2026-10-13T17:00:04Z' },
  ],
  running: true,
  title: 'Example app · deploy review',
  has_more: false,
}

const STALL_WAIT_MS = 14_000
let failures = 0
const browser = await chromium.launch()

for (const [theme, width] of [['dark', 720], ['light', 720], ['dark', 360]]) {
  const page = await browser.newPage({ viewport: { width: width + 40, height: 560 } })
  let reads = 0
  await page.route('**/api/chat/slots/**', route => {
    reads++
    return reads === 1
      ? route.fulfill({ json: PAGE })
      : route.fulfill({ status: 503, json: { error: 'unavailable' } })
  })
  await page.goto(`${BASE}/capture/embed-stalled-poll.html?theme=${theme}&w=${width}`, { waitUntil: 'load' })
  await page.getByText('Example app', { exact: false }).first().waitFor()
  await page.waitForTimeout(STALL_WAIT_MS) // waiting out the real stall window in a real browser, not a test barrier
  await page.mouse.move(5, 5)

  const streaming = await page.getByText('streaming', { exact: true }).count()
  const notice = await page.getByTestId('chat-embed-stalled').count()
  const reconnect = await page.getByRole('button', { name: 'Reconnect' }).count()
  console.log(`[${LABEL} ${theme} ${width}] reads=${reads} streaming=${streaming > 0} notice=${notice > 0} reconnect=${reconnect > 0}`)
  if (ASSERT && (streaming > 0 || notice === 0 || reconnect === 0 || reads > 12)) {
    console.error('FAIL: stale page still reads as running, or the poll did not back off')
    failures++
  }
  await page.locator('[data-capture-box]').screenshot({ path: `${OUT}/${LABEL}-${theme}-${width}.png` })
  await page.close()
}

await browser.close()
if (failures) {
  console.error(`${failures} assertion failure(s)`)
  process.exit(1)
}
console.log('ALL GREEN')
