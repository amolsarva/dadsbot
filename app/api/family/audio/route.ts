import { NextResponse } from 'next/server'
import { isFamily } from '@/lib/auth'
import { getSession } from '@/lib/db'
import { store } from '@/lib/store'

export const runtime = 'nodejs'

/** Plays or downloads one recorded part. Family only. */
export async function GET(req: Request) {
  if (!(await isFamily())) return new NextResponse('Not signed in', { status: 401 })
  const u = new URL(req.url)
  const s = await getSession(u.searchParams.get('pid') || '', u.searchParams.get('sid') || '')
  const idx = Number(u.searchParams.get('part') || 0)
  const part = s?.audio?.parts?.[idx]
  if (!s || !part) return new NextResponse('Not found', { status: 404 })
  const st = await store()
  const signed = await st.signedUrl(part.key, 6 * 3600)
  if (signed) {
    const target = u.searchParams.get('download') ? `${signed}&download=${encodeURIComponent(downloadName(s.startedAt, idx, s.audio!.ext))}` : signed
    return NextResponse.redirect(target, 302)
  }
  const buf = await st.get(part.key)
  if (!buf) return new NextResponse('Not found', { status: 404 })
  const headers: Record<string, string> = { 'content-type': s.audio!.mime, 'content-length': String(buf.length), 'accept-ranges': 'bytes' }
  if (u.searchParams.get('download')) headers['content-disposition'] = `attachment; filename="${downloadName(s.startedAt, idx, s.audio!.ext)}"`
  // Simple Range support so Safari's <audio> can seek.
  const range = req.headers.get('range')
  const m = range && /bytes=(\d*)-(\d*)/.exec(range)
  if (m) {
    const start = m[1] ? Number(m[1]) : 0
    const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1
    return new NextResponse(new Uint8Array(buf.subarray(start, end + 1)), {
      status: 206,
      headers: { ...headers, 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${buf.length}` },
    })
  }
  return new NextResponse(new Uint8Array(buf), { headers })
}

function downloadName(startedAt: string, idx: number, ext: string) {
  return `conversation-${startedAt.slice(0, 10)}${idx ? `-part${idx + 1}` : ''}.${ext}`
}
