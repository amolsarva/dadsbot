import { NextResponse } from 'next/server'
import { checkPasscode, FAMILY_COOKIE, makeFamilyCookie } from '@/lib/auth'

export const runtime = 'nodejs'

const attempts = new Map<string, { n: number; at: number }>()

export async function POST(req: Request) {
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'local'
  const a = attempts.get(ip)
  if (a && a.n >= 8 && Date.now() - a.at < 15 * 60_000) {
    return NextResponse.redirect(new URL('/?e=slow', req.url), 303)
  }
  const form = await req.formData()
  const code = String(form.get('passcode') || '')
  if (!checkPasscode(code)) {
    attempts.set(ip, { n: (a && Date.now() - a.at < 15 * 60_000 ? a.n : 0) + 1, at: Date.now() })
    await new Promise((r) => setTimeout(r, 600))
    return NextResponse.redirect(new URL('/?e=wrong', req.url), 303)
  }
  attempts.delete(ip)
  const c = makeFamilyCookie()
  const res = NextResponse.redirect(new URL('/family', req.url), 303)
  res.cookies.set(FAMILY_COOKIE, c.value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: c.maxAge,
  })
  return res
}
