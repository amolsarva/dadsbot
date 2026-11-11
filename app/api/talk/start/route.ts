import { after } from 'next/server'
import { listAudioChunks, getSession, getStory, listSessions, meaningful, newId, now, personForLink, saveSession, type Session } from '@/lib/db'
import { buildInstructions, transcriptionHint } from '@/lib/interviewer'
import { mintRealtimeSecret } from '@/lib/openai'
import { sweepStale } from '@/lib/process'
import { fail, ok, readJson } from '@/lib/http'

export const runtime = 'nodejs'
export const maxDuration = 30

const MAX_SESSIONS_PER_DAY = 25

export async function POST(req: Request) {
  const body = await readJson(req)
  const person = await personForLink(body.link)
  if (!person) return fail(404, 'This link is not working anymore. Please ask your family for a new one.')

  try {
    const sessions = await listSessions(person.id)
    const today = new Date().toISOString().slice(0, 10)
    if (sessions.filter((s) => s.startedAt.startsWith(today)).length >= MAX_SESSIONS_PER_DAY) {
      return fail(429, "That's a lot of conversations for one day. Let's pick this up again tomorrow.")
    }

    // Reconnecting mid-conversation keeps the same session so nothing is split.
    let session: Session | null = null
    if (typeof body.resume === 'string') {
      const prev = await getSession(person.id, body.resume)
      if (prev && prev.status === 'live') session = prev
    }
    if (!session) {
      session = {
        id: newId(),
        personId: person.id,
        startedAt: now(),
        lastActivityAt: now(),
        status: 'live',
        version: 0,
        turns: [],
        durationSec: 0,
      }
      await saveSession(session)
    }

    const story = await getStory(person.id)
    const past = meaningful(sessions).filter((s) => s.id !== session!.id)
    const instructions = buildInstructions({
      person,
      story,
      recent: past,
      current: session,
      sessionNumber: past.length + 1,
    })
    const secret = await mintRealtimeSecret({
      instructions,
      voice: person.voice,
      transcriptionPrompt: transcriptionHint(person, story),
      language: person.language,
    })

    // Wrap up any earlier conversation that was abandoned (closed tab etc).
    const others = sessions.filter((s) => s.id !== session!.id)
    after(() => sweepStale(others).catch((e) => console.error('[start] sweep failed', e)))

    const groups = await listAudioChunks(session.id)
    const segment = groups.length ? groups[groups.length - 1][0] + 1 : 0

    return ok({
      sessionId: session.id,
      segment,
      secret: secret.secret,
      model: secret.model,
      resumed: session.turns.length > 0,
      turns: session.turns,
    })
  } catch (e) {
    return fail(502, "I couldn't get ready just now. Please try again in a minute.", e)
  }
}
