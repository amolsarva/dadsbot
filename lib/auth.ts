import { createHmac, timingSafeEqual, createHash } from 'node:crypto'
import { cookies } from 'next/headers'

export const FAMILY_COOKIE = 'dadsbot_family'
const MAX_AGE_DAYS = 90

function secret() {
  const s = process.env.AUTH_SECRET || ''
  if (s.length >= 16) return s
  // Fall back to something deployment-specific so cookies are never signed with a constant.
  const base = `${process.env.FAMILY_PASSCODE || ''}|${process.env.SUPABASE_SERVICE_ROLE_KEY || ''}|${process.env.OPENAI_API_KEY || ''}`
  return createHash('sha256').update(base).digest('hex')
}

function sign(payload: string) {
  return createHmac('sha256', secret()).update(payload).digest('base64url')
}

export function familyPasscodeConfigured() {
  return (process.env.FAMILY_PASSCODE || '').trim().length > 0
}

export function checkPasscode(input: string) {
  const want = (process.env.FAMILY_PASSCODE || '').trim()
  if (!want) return false
  const a = createHash('sha256').update(input.trim().toLowerCase()).digest()
  const b = createHash('sha256').update(want.toLowerCase()).digest()
  return timingSafeEqual(a, b)
}

export function makeFamilyCookie() {
  const exp = Date.now() + MAX_AGE_DAYS * 86400_000
  const payload = `family.${exp}`
  return { value: `${payload}.${sign(payload)}`, maxAge: MAX_AGE_DAYS * 86400 }
}

export function verifyFamilyCookie(value: string | undefined | null) {
  if (!value) return false
  const i = value.lastIndexOf('.')
  if (i < 0) return false
  const payload = value.slice(0, i)
  const sig = value.slice(i + 1)
  const want = sign(payload)
  if (sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return false
  const exp = Number(payload.split('.')[1])
  return Number.isFinite(exp) && exp > Date.now()
}

export async function isFamily() {
  const jar = await cookies()
  return verifyFamilyCookie(jar.get(FAMILY_COOKIE)?.value)
}
