import { NextResponse } from 'next/server'
import { store, storageConfig } from '@/lib/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Liveness + config presence. Never returns values. */
export async function GET() {
  const checks: Record<string, boolean> = {
    openai: !!process.env.OPENAI_API_KEY,
    familyPasscode: !!process.env.FAMILY_PASSCODE,
    authSecret: (process.env.AUTH_SECRET || '').length >= 16,
  }
  let storage = false
  try {
    const s = await store()
    await s.list('people')
    storage = true
  } catch {}
  checks.storage = storage
  const ok = checks.openai && checks.familyPasscode && checks.storage
  return NextResponse.json({ ok, storage: storageConfig().mode, checks }, { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store' } })
}
