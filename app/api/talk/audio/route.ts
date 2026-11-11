import { audioChunkKey, getSession, personForLink, validId } from '@/lib/db'
import { store } from '@/lib/store'
import { fail, ok } from '@/lib/http'

export const runtime = 'nodejs'

const MAX_CHUNK = 4 * 1024 * 1024

/** Receives one ~10 second piece of the conversation recording. */
export async function POST(req: Request) {
  const u = new URL(req.url)
  const person = await personForLink(u.searchParams.get('link'))
  if (!person) return fail(404, 'This link is not working anymore.')
  const sid = u.searchParams.get('sessionId')
  if (!validId(sid)) return fail(400, 'Bad request.')
  const seg = Number(u.searchParams.get('seg'))
  const seq = Number(u.searchParams.get('seq'))
  if (!Number.isInteger(seg) || seg < 0 || seg > 999 || !Number.isInteger(seq) || seq < 0 || seq > 99999) {
    return fail(400, 'Bad request.')
  }
  const s = await getSession(person.id, sid)
  if (!s?.audio) return fail(409, 'Recording not set up yet.')
  const buf = Buffer.from(await req.arrayBuffer())
  if (!buf.length) return ok({ skipped: true })
  if (buf.length > MAX_CHUNK) return fail(413, 'Audio piece too large.')
  try {
    await (await store()).put(audioChunkKey(sid, seg, seq, s.audio.ext), buf, s.audio.mime)
  } catch (e) {
    return fail(503, 'Upload failed; will retry.', e)
  }
  return ok()
}
