import { describe, expect, it, beforeAll } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

beforeAll(() => {
  process.env.STORAGE = 'local'
  process.env.LOCAL_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'dadsbot-test-'))
  process.env.AUTH_SECRET = 'x'.repeat(32)
  process.env.FAMILY_PASSCODE = 'Mango-River-42'
})

describe('mergeTurns', async () => {
  const { mergeTurns, cleanTurns } = await import('@/lib/db')
  const t = (id: string, text: string, at: string, role: 'storyteller' | 'interviewer' = 'storyteller') => ({ id, role, text, at })

  it('never shrinks the transcript when a stale snapshot arrives', () => {
    const existing = [t('a', 'one', '2026-01-01T00:00:01Z'), t('b', 'two', '2026-01-01T00:00:02Z')]
    const merged = mergeTurns(existing, [t('a', 'one', '2026-01-01T00:00:01Z')])
    expect(merged.map((x) => x.id)).toEqual(['a', 'b'])
  })

  it('keeps known text when an update arrives with the text still empty', () => {
    const merged = mergeTurns([t('a', 'hello', '2026-01-01T00:00:01Z')], [t('a', '', '2026-01-01T00:00:01Z')])
    expect(merged[0].text).toBe('hello')
  })

  it('orders by time', () => {
    const merged = mergeTurns([t('b', 'second', '2026-01-01T00:00:02Z')], [t('a', 'first', '2026-01-01T00:00:01Z')])
    expect(merged.map((x) => x.id)).toEqual(['a', 'b'])
  })

  it('rejects malformed turns', () => {
    expect(cleanTurns([{ id: 'x', role: 'hacker', text: 'hi' }, { id: 1, role: 'storyteller', text: 'hi' }, null])).toEqual([])
  })
})

describe('family cookie', async () => {
  const { makeFamilyCookie, verifyFamilyCookie, checkPasscode } = await import('@/lib/auth')
  it('accepts its own cookie and rejects tampering', () => {
    const c = makeFamilyCookie()
    expect(verifyFamilyCookie(c.value)).toBe(true)
    expect(verifyFamilyCookie(c.value.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A')))).toBe(false)
    expect(verifyFamilyCookie('family.99999999999999.abc')).toBe(false)
    expect(verifyFamilyCookie(undefined)).toBe(false)
  })
  it('passcode check is case- and space-insensitive', () => {
    expect(checkPasscode(' mango-river-42 ')).toBe(true)
    expect(checkPasscode('mango-river-43')).toBe(false)
  })
})

describe('people, links and storage', async () => {
  const db = await import('@/lib/db')
  it('creates a person reachable by link, and rotating the link kills the old one', async () => {
    const p = await db.createPerson({ name: 'Raj Sarva', callName: 'Dad', about: 'Born in Machilipatnam.', language: '', voice: 'marin' })
    expect((await db.personForLink(p.linkId))?.id).toBe(p.id)
    const old = p.linkId
    await db.rotateLink(p)
    expect(await db.personForLink(old)).toBeNull()
    expect((await db.personForLink(p.linkId))?.id).toBe(p.id)
    expect(await db.personForLink('../../etc/passwd')).toBeNull()
  })
  it('stores and lists sessions newest first', async () => {
    const p = await db.createPerson({ name: 'A', callName: 'A', about: '', language: '', voice: 'marin' })
    for (const at of ['2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z']) {
      await db.saveSession({ id: db.newId(), personId: p.id, startedAt: at, lastActivityAt: at, status: 'live', version: 0, turns: [], durationSec: 0 })
    }
    const list = await db.listSessions(p.id)
    expect(list.map((s) => s.startedAt)).toEqual(['2026-02-01T00:00:00Z', '2026-01-01T00:00:00Z'])
  })
})

describe('interviewer instructions', async () => {
  const { buildInstructions, transcriptionHint } = await import('@/lib/interviewer')
  const person = { id: 'p1', name: 'Raj Sarva', callName: 'Dad', about: 'Grew up in Machilipatnam.', language: '', voice: 'marin', linkId: 'x', createdAt: '', updatedAt: '', topics: [{ id: 't1', text: 'How he met Mom', addedAt: '' }] }
  it('first conversation introduces itself; later ones do not', () => {
    const first = buildInstructions({ person, story: '', recent: [], sessionNumber: 1 })
    expect(first).toContain('very first conversation')
    const later = buildInstructions({ person, story: '## People\n- Father: a doctor', recent: [], sessionNumber: 3 })
    expect(later).toContain('talked with Dad before')
    expect(later).toContain('Father: a doctor')
    expect(later).toContain('How he met Mom')
  })
  it('resumes mid-conversation without re-introducing', () => {
    const s = { id: 's', personId: 'p1', startedAt: '', lastActivityAt: '', status: 'live' as const, version: 1, durationSec: 0, turns: [{ id: 'a', role: 'storyteller' as const, text: 'We lived by the sea', at: '' }] }
    const txt = buildInstructions({ person, story: '', recent: [], current: s, sessionNumber: 2 })
    expect(txt).toContain('got cut off')
    expect(txt).toContain('We lived by the sea')
  })
  it('passes proper nouns to the transcriber', () => {
    expect(transcriptionHint(person, '')).toContain('Machilipatnam')
  })
})
