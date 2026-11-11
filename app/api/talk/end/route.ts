import { after } from 'next/server'
import { cleanTurns, getSession, mergeTurns, now, personForLink, saveSession } from '@/lib/db'
import { processSession } from '@/lib/process'
import { fail, ok, readJson } from '@/lib/http'

export const runtime = 'nodejs'
export const maxDuration = 300

/**
 * Called when the storyteller presses "I'm done", and also via sendBeacon
 * when the page is closed, so the final transcript is never lost.
 */
export async function POST(req: Request) {
  const body = await readJson(req)
  const person = await personForLink(body.link)
  if (!person) return fail(404, 'This link is not working anymore.')
  const s = await getSession(person.id, body.sessionId)
  if (!s) return fail(404, 'Conversation not found.')

  const version = Number(body.version) || 0
  if (version > s.version) {
    s.turns = mergeTurns(s.turns, cleanTurns(body.turns))
    s.version = version
  }
  const dur = Number(body.durationSec)
  if (Number.isFinite(dur) && dur > s.durationSec) s.durationSec = Math.min(Math.round(dur), 6 * 3600)
  s.lastActivityAt = now()

  // "pagehide" just means the tab went away; it may come back (phone locked,
  // app switched). Save, but leave it live; the stale sweep finishes it later.
  if (body.reason === 'pagehide') {
    await saveSession(s)
    return ok()
  }

  if (s.status === 'live') {
    s.status = 'ended'
    s.endedAt = now()
  }
  await saveSession(s)
  // Give the last audio chunk a moment to land, then summarise in the background.
  after(async () => {
    await new Promise((r) => setTimeout(r, 4000))
    await processSession(person.id, s.id).catch((e) => console.error('[end] process failed', e))
  })
  return ok()
}
