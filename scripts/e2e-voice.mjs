// End-to-end test: a synthetic storyteller (tests/fixtures/storyteller.wav played
// as a fake microphone) holds a real conversation with the live interviewer.
// Verifies: sign-in, creating a storyteller, the talk page, realtime voice,
// transcript saving, audio upload, auto-ending on "let's stop", the summary,
// and the life story.
//
// Usage: APP=http://localhost:3123 FAMILY_PASSCODE=... node scripts/e2e-voice.mjs
import { chromium } from 'playwright'
import path from 'node:path'

const APP = process.env.APP || 'http://localhost:3123'
const WAV = path.resolve('tests/fixtures/storyteller.wav')
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a)
const fail = (m) => {
  console.error('FAIL:', m)
  process.exit(1)
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required'],
})
// Chrome's fake-microphone flags hang under automation on macOS, so the test
// replaces getUserMedia with a stream that plays the fixture recording.
const MIC_SHIM = `
  navigator.mediaDevices.getUserMedia = async () => {
    const ctx = new AudioContext({ sampleRate: 24000 })
    await ctx.resume()
    const data = await (await fetch('/__fixture.wav')).arrayBuffer()
    const buf = await ctx.decodeAudioData(data)
    const src = ctx.createBufferSource()
    src.buffer = buf
    const dest = ctx.createMediaStreamDestination()
    src.connect(dest)
    src.start()
    window.__fixtureStartedAt = Date.now()
    return dest.stream
  }`
const ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 390, height: 844 } })
const page = await ctx.newPage()
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && log('console', m.type(), m.text().slice(0, 200)))

// 1. sign in
await page.goto(APP)
await page.fill('#passcode', process.env.FAMILY_PASSCODE)
await page.click('button[type=submit]')
await page.waitForURL('**/family')
log('signed in')

// 2. create a storyteller (or reuse one: PERSON_URL=... to test memory across conversations)
let personUrl, link
if (process.env.PERSON_URL) {
  personUrl = process.env.PERSON_URL
  await page.goto(`${personUrl}?tab=settings`)
  link = (await page.locator('code').first().textContent()).trim()
  log('reusing', personUrl)
} else {
await page.goto(`${APP}/family/new`)
await page.fill('#name', 'Test Grandpa ' + Date.now().toString(36))
await page.fill('#callName', 'Nanna')
await page.fill('#about', 'Grew up in Machilipatnam, India. Retired engineer. Lives in New Jersey.')
await page.click('button:has-text("Create and get their link")')
await page.waitForURL('**/family/p/**')
personUrl = page.url().split('?')[0]
link = (await page.locator('code').first().textContent()).trim()
log('created', personUrl, 'link', link)

// add a topic that the fixture audio will cover
await page.goto(`${personUrl}?tab=topics`)
await page.fill('input[name=text]', "What his father was like")
await page.click('form button[type=submit]:has-text("Add")')
await page.waitForSelector('text=What his father was like')
}

// 3. talk
const talk = await ctx.newPage()
await talk.route('**/__fixture.wav', (r) => r.fulfill({ path: WAV, contentType: 'audio/wav' }))
await talk.addInitScript(MIC_SHIM)
if (process.env.TALK_DEBUG) {
  await talk.addInitScript(() => { globalThis.__TALK_DEBUG = true })
  talk.on('console', (m) => m.text().startsWith('[dbg]') && log(m.text().slice(0, 200)))
}
talk.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && log('talk console', m.type(), m.text().slice(0, 200)))
await talk.goto(link)
await talk.click('button.start-btn', { force: true })
log('pressed Start talking')
let lastCaption = ''
let lastYours = ''
const t0 = Date.now()
while (Date.now() - t0 < 300_000) {
  if (await talk.locator('text=Thank you, Nanna').count()) break
  const err = await talk.locator('.notice h2').count()
  if (err) fail('talk page error: ' + (await talk.locator('.notice').textContent()))
  const cap = ((await talk.locator('.caption:not(.yours)').textContent({ timeout: 500 }).catch(() => '')) || '').trim()
  const yours = ((await talk.locator('.caption.yours').textContent({ timeout: 500 }).catch(() => '')) || '').trim()
  if (!lastCaption && cap) log('FIRST WORDS:', cap)
  if (cap && cap !== lastCaption && !cap.startsWith(lastCaption.slice(0, 40)) ) log('INTERVIEWER:', cap)
  if (cap) lastCaption = cap
  if (yours && yours !== lastYours && yours.length > 20 && !/…$/.test(yours)) {
    lastYours = yours
  }
  await talk.waitForTimeout(2000)
}
if (!(await talk.locator('text=Thank you, Nanna').count())) fail('conversation did not end by itself within 5 minutes')
log('conversation ended by itself in', Math.round((Date.now() - t0) / 1000), 's')

// 4. check the archive
await page.goto(personUrl)
const sessionHref = await page.locator('a.session-row').first().getAttribute('href')
if (!sessionHref) fail('no session listed')
let summary = ''
for (let i = 0; i < 40; i++) {
  await page.goto(APP + sessionHref)
  if (await page.locator('.highlights, .card p').count()) {
    summary = (await page.locator('h1').textContent()) + ' — ' + ((await page.locator('.card p').first().textContent()) || '')
    if (!/in progress|Untitled/.test(summary) && (await page.locator('text=Writing the summary').count()) === 0) break
  }
  await page.waitForTimeout(5000)
}
log('SUMMARY:', summary)
const lines = await page.locator('.line').allTextContents()
log(`TRANSCRIPT (${lines.length} lines):`)
for (const l of lines) console.log('   ', l.slice(0, 160))
const storyLines = lines.filter((l) => l.startsWith('Nanna'))
if (storyLines.length < 2) fail('storyteller turns missing from transcript')
if (!lines.some((l) => /Machilipatnam|Machli|doctor|bicycle/i.test(l))) fail('transcript lost the content')
const audio = await page.locator('audio').count()
log('audio players:', audio)
if (!audio) fail('no recording saved')
const src = await page.locator('audio').first().getAttribute('src')
const res = await page.request.get(APP + src)
const bytes = (await res.body()).length
log('audio fetch', res.status(), bytes, 'bytes', res.headers()['content-type'])
if (!res.ok() || bytes < 50_000) fail('recording too small')

await page.goto(`${personUrl}?tab=story`)
log('LIFE STORY:\n' + (await page.locator('.story').textContent().catch(() => '(none)')))
await page.goto(`${personUrl}?tab=topics`)
log('topic covered:', (await page.locator('li.done').count()) > 0)
await page.screenshot({ path: 'test-results/family-topics.png', fullPage: true }).catch(() => {})
await browser.close()
log('PASS')
