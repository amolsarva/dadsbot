import { cleanTurns, getSession, mergeTurns, now, personForLink, saveSession } from '@/lib/db'
import { fail, ok, readJson } from '@/lib/http'

export const runtime = 'nodejs'

const EXT_FOR_MIME: Record<string, string> = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg' }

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
  if (typeof body.audioMime === 'string' && !s.audio) {
    const mime = body.audioMime.split(';')[0].trim()
    if (EXT_FOR_MIME[mime]) s.audio = { mime, ext: EXT_FOR_MIME[mime] }
  }
  s.lastActivityAt = now()
  try {
    await saveSession(s)
  } catch (e) {
    return fail(503, 'Saving failed for a moment; will retry.', e)
  }
  return ok({ version: s.version, turns: s.turns.length })
}
