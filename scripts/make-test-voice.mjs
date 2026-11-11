// Builds test/fixtures/storyteller.wav: a synthetic older storyteller answering
// three questions with pauses between, for the end-to-end voice test.
// Usage: OPENAI_API_KEY=... node scripts/make-test-voice.mjs
import { writeFileSync, mkdirSync } from 'node:fs'

const LINES = [
  "I was born in Machilipatnam, a small town on the coast of Andhra Pradesh. Nineteen forty eight. My father was the town doctor, so everybody knew our family. Our house was near the market, and in the mornings you could smell the fish and the jasmine together.",
  "My father's name was Venkat Rao. He was very strict, but fair. He would take me on his rounds on his bicycle sometimes. I sat on the front bar and he would tell me about each patient before we went in.",
  "You know, I am getting a bit tired now. Let's stop here for today, and we can talk again tomorrow. Thank you.",
]
const GAPS = [14, 30, 30, 90] // seconds of silence: before first line, after each line

const key = process.env.OPENAI_API_KEY
const RATE = 24000
async function tts(text) {
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4o-mini-tts',
      voice: 'ash',
      input: text,
      response_format: 'pcm',
      instructions: 'You are a 77-year-old man from coastal Andhra Pradesh, speaking English with a gentle Indian accent, slowly and warmly, with small natural pauses, remembering your childhood.',
    }),
  })
  if (!r.ok) throw new Error(`tts ${r.status} ${await r.text()}`)
  return Buffer.from(await r.arrayBuffer())
}
const silence = (s) => Buffer.alloc(Math.round(s * RATE) * 2)
const pieces = [silence(GAPS[0])]
for (let i = 0; i < LINES.length; i++) {
  pieces.push(await tts(LINES[i]), silence(GAPS[i + 1]))
}
const pcm = Buffer.concat(pieces)
const h = Buffer.alloc(44)
h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12)
h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24)
h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
mkdirSync('tests/fixtures', { recursive: true })
writeFileSync('tests/fixtures/storyteller.wav', Buffer.concat([h, pcm]))
console.log('wrote tests/fixtures/storyteller.wav', (pcm.length / RATE / 2).toFixed(1), 's')
