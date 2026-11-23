import { test, expect, type Page, type Route } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Drives the real interview loop in the browser: a fake microphone that
 * "speaks" a tone burst and then goes quiet, with every API stubbed so the
 * test needs no keys, no Supabase and no model. It checks what the server
 * would actually receive — turn numbers, session ids, audio formats — and
 * that every failure the storyteller could hit has a working Try again.
 *
 * Run: npm run test:ui -- interview-loop
 */

const baseUrl = process.env.PLAYWRIGHT_TEST_BASE_URL || 'http://localhost:3000'
const accessKeyword = process.env.ACCESS_KEYWORD || 'e2e-family'

function writeWav(file: string, segments: Array<{ seconds: number; tone: boolean }>) {
  const rate = 16000
  const samples: number[] = []
  for (const segment of segments) {
    const count = Math.round(rate * segment.seconds)
    for (let i = 0; i < count; i += 1) {
      samples.push(
        segment.tone
          ? Math.round(12000 * Math.sin((2 * Math.PI * 800 * i) / rate) * (0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * i) / rate)))
          : 0,
      )
    }
  }
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((value, index) => data.writeInt16LE(value, index * 2))
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  fs.writeFileSync(file, Buffer.concat([header, data]))
}

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dadsbot-e2e-'))
const micFile = path.join(fixtureDir, 'speech.wav')
const voiceFile = path.join(fixtureDir, 'voice.wav')
// Chrome loops this file: quiet (calibration), ~2.5s of "speech", then a pause
// long enough to end the turn.
writeWav(micFile, [
  { seconds: 1.5, tone: false },
  { seconds: 2.5, tone: true },
  { seconds: 6, tone: false },
])
writeWav(voiceFile, [{ seconds: 0.4, tone: true }])
const voiceBase64 = fs.readFileSync(voiceFile).toString('base64')

test.use({
  launchOptions: {
    ...(process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {}),
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${micFile}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  },
  permissions: ['microphone'],
})

test.describe.configure({ timeout: 120_000 })

type Faults = {
  tts?: boolean
  askFailOnce?: boolean
  introFallback?: boolean
  startFailOnce?: boolean
  saveFailOnce?: boolean
}

type ServerView = {
  sessionsStarted: number
  asks: Array<{ sessionId: string; turn: number; format: string; audioLength: number }>
  saved: Array<{ sessionId: string; turn: number; mime: string }>
  finalized: string[]
}

async function stubApi(page: Page, faults: Faults = {}): Promise<ServerView> {
  const view: ServerView = { sessionsStarted: 0, asks: [], saved: [], finalized: [] }
  let saveAttempts = 0
  const pending = { ...faults }
  await page.route('**/api/**', async (route: Route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    const reply = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    let body: any = null
    try {
      body = request.postDataJSON()
    } catch {}

    if (pathname === '/api/session/start') {
      if (pending.startFailOnce) {
        pending.startFailOnce = false
        return reply(500, { ok: false, error: 'injected' })
      }
      view.sessionsStarted += 1
      return reply(200, { id: `sess-${view.sessionsStarted}` })
    }
    if (/^\/api\/session\/[^/]+\/intro$/.test(pathname)) {
      return reply(
        200,
        pending.introFallback
          ? { ok: true, fallback: true, message: 'What memory would you like to share?' }
          : { ok: true, message: 'Tell me about the house you grew up in.' },
      )
    }
    if (pathname === '/api/ask-audio') {
      view.asks.push({
        sessionId: body?.sessionId,
        turn: body?.turn,
        format: body?.format,
        audioLength: (body?.audio || '').length,
      })
      if (pending.askFailOnce) {
        pending.askFailOnce = false
        return reply(502, { ok: false, reply: '', transcript: '', debug: { usedFallback: true, reason: 'exception' } })
      }
      const n = view.asks.length
      return reply(200, {
        ok: true,
        provider: 'google',
        reply: `Lovely. Tell me more (${n}).`,
        transcript: `I grew up on a farm (${n}).`,
        end_intent: false,
        debug: { usedFallback: false },
      })
    }
    if (pathname === '/api/tts') {
      return pending.tts ? reply(500, { error: 'down' }) : reply(200, { audioBase64: voiceBase64, mime: 'audio/wav' })
    }
    if (pathname === '/api/save-turn') {
      saveAttempts += 1
      if (pending.saveFailOnce && saveAttempts === 1) return reply(500, { ok: false, error: 'injected' })
      // Mirror the (session_id, turn) unique index in docs/supabase-schema.sql.
      if (view.saved.some((row) => row.sessionId === body?.sessionId && row.turn === body?.turn)) {
        return reply(400, { ok: false, error: 'duplicate key value violates unique constraint' })
      }
      view.saved.push({ sessionId: body?.sessionId, turn: body?.turn, mime: body?.mime })
      return reply(200, { ok: true })
    }
    if (pathname === '/api/session-audio/upload-url') {
      return reply(200, { ok: true, uploadUrl: `${baseUrl}/api/__fake-storage`, path: 'sessions/x/audio.webm' })
    }
    if (pathname === '/api/save-session-audio') return reply(200, { ok: true, url: 'https://storage.test/audio.webm' })
    if (pathname === '/api/finalize-session') {
      view.finalized.push(body?.sessionId)
      return reply(200, { ok: true })
    }
    return reply(200, { ok: true })
  })
  return view
}

async function openRecorder(page: Page) {
  const auth = await page.request.post(`${baseUrl}/api/access`, { data: { keyword: accessKeyword } })
  expect(auth.ok(), 'set ACCESS_KEYWORD to match the server under test').toBeTruthy()
  await page.goto(`${baseUrl}/u/e2e-tester`)
  await expect(page.locator('.hero-button')).toBeEnabled()
}

async function finish(page: Page) {
  await page.getByRole('button', { name: /I.m finished/i }).click()
  await expect(page.locator('.hero-button')).toContainText('All done', { timeout: 30_000 })
}

test('numbers every turn and gives each new story its own session', async ({ page }) => {
  const server = await stubApi(page)
  await openRecorder(page)
  await page.locator('.hero-button').click()
  await expect.poll(() => server.saved.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(3)
  await finish(page)

  await page.getByRole('button', { name: /start again/i }).click()
  await expect.poll(() => server.sessionsStarted).toBe(2)
  await page.locator('.hero-button').click()
  await expect.poll(() => server.saved.filter((row) => row.sessionId === 'sess-2').length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2)

  const turnsFor = (id: string) => server.saved.filter((row) => row.sessionId === id).map((row) => row.turn)
  expect(turnsFor('sess-1').slice(0, 3)).toEqual([1, 2, 3])
  expect(turnsFor('sess-2').slice(0, 2)).toEqual([1, 2])
  expect(server.finalized).toEqual(['sess-1'])
  // The saved audio is labelled with the container the browser recorded.
  expect(server.saved[0].mime).toMatch(/^audio\//)
  expect(server.asks[0].format).toBe(server.saved[0].mime.includes('mp4') ? 'mp4' : 'webm')
})

test('keeps going on the browser voice when the hosted voice is down', async ({ page }) => {
  const server = await stubApi(page, { tts: true })
  await openRecorder(page)
  await page.locator('.hero-button').click()
  await expect(page.locator('.recorder-caption')).toContainText('house you grew up in')
  await expect.poll(() => server.saved.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2)
  await expect(page.locator('.alert-banner')).toHaveCount(0)
  await finish(page)
})

test('re-sends the same answer after a failed turn, without asking for it again', async ({ page }) => {
  const server = await stubApi(page, { askFailOnce: true })
  await openRecorder(page)
  await page.locator('.hero-button').click()
  await expect(page.locator('.alert-banner')).toContainText('no need to repeat it', { timeout: 30_000 })
  await page.getByRole('button', { name: /try again/i }).click()
  await expect.poll(() => server.saved.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
  expect(server.asks[1].turn).toBe(1)
  expect(server.asks[1].audioLength).toBe(server.asks[0].audioLength)
  await finish(page)
})

test('Try again recovers when the session could not start', async ({ page }) => {
  const server = await stubApi(page, { startFailOnce: true })
  const auth = await page.request.post(`${baseUrl}/api/access`, { data: { keyword: accessKeyword } })
  expect(auth.ok()).toBeTruthy()
  await page.goto(`${baseUrl}/u/e2e-tester`)
  await expect(page.locator('.alert-banner')).toBeVisible()
  await expect(page.locator('.hero-button')).toBeDisabled()
  await page.getByRole('button', { name: /try again/i }).click()
  await expect(page.locator('.hero-button')).toBeEnabled()
  await page.locator('.hero-button').click()
  await expect.poll(() => server.saved.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1)
})

test('uses the fallback opener instead of stopping', async ({ page }) => {
  const server = await stubApi(page, { introFallback: true })
  await openRecorder(page)
  await page.locator('.hero-button').click()
  await expect.poll(() => server.saved.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1)
  await expect(page.locator('.alert-banner')).toHaveCount(0)
})

test('retries a failed save on its own', async ({ page }) => {
  const server = await stubApi(page, { saveFailOnce: true })
  await openRecorder(page)
  await page.locator('.hero-button').click()
  await expect.poll(() => server.saved.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2)
  expect(server.saved.map((row) => row.turn).slice(0, 2)).toEqual([1, 2])
  await expect(page.locator('.alert-banner')).toHaveCount(0)
})
