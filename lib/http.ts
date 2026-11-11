import { NextResponse } from 'next/server'

export function ok(data: Record<string, unknown> = {}) {
  return NextResponse.json({ ok: true, ...data }, { headers: { 'cache-control': 'no-store' } })
}

/** `message` is shown to the storyteller, so it must be plain language. */
export function fail(status: number, message: string, detail?: unknown) {
  if (detail) console.error('[api]', status, message, detail)
  return NextResponse.json({ ok: false, message }, { status, headers: { 'cache-control': 'no-store' } })
}

export async function readJson(req: Request): Promise<Record<string, any>> {
  try {
    const text = await req.text()
    return text ? JSON.parse(text) : {}
  } catch {
    return {}
  }
}
