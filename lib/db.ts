import { randomBytes } from 'node:crypto'
import { getJson, putJson, getText, putText, store } from './store'

export type Role = 'storyteller' | 'interviewer'

export interface Turn {
  id: string
  role: Role
  text: string
  at: string
}

export interface Topic {
  id: string
  text: string
  addedAt: string
  coveredAt?: string
  coveredIn?: string
}

export interface Person {
  id: string
  name: string
  /** What the interviewer calls them out loud, e.g. "Dad", "Nanna", "Raj". */
  callName: string
  /** Background the family supplies: where they grew up, family names, tender subjects to avoid. */
  about: string
  /** Language(s) they're most comfortable in, free text. */
  language: string
  voice: string
  linkId: string
  createdAt: string
  updatedAt: string
  topics: Topic[]
}

export type SessionStatus = 'live' | 'ended' | 'processed' | 'failed'

export interface Session {
  id: string
  personId: string
  startedAt: string
  lastActivityAt: string
  endedAt?: string
  status: SessionStatus
  /** Monotonic counter from the browser so a stale transcript save never overwrites a newer one. */
  version: number
  turns: Turn[]
  durationSec: number
  /** Audio is recorded in segments (a new one after every reconnect), each uploaded in ~10s chunks. */
  audio?: { mime: string; ext: string; parts?: Array<{ key: string; bytes: number }> }
  title?: string
  summary?: string
  highlights?: string[]
  processedAt?: string
  processError?: string
  model?: string
  /** Hidden by the family (e.g. a test call). Kept, never deleted. */
  hiddenAt?: string
}

export const VOICES = ['marin', 'cedar', 'sage', 'coral', 'verse', 'ash', 'ballad', 'alloy', 'shimmer', 'echo'] as const

export function newId(bytes = 9) {
  return randomBytes(bytes).toString('base64url')
}

export const now = () => new Date().toISOString()

const ID_RE = /^[A-Za-z0-9_-]{6,64}$/
export function validId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id)
}

const personKey = (id: string) => `people/${id}.json`
const storyKey = (id: string) => `people/${id}/story.md`
const sessionKey = (pid: string, sid: string) => `people/${pid}/sessions/${sid}.json`
const linkKey = (linkId: string) => `links/${linkId}.json`

// ---------- people ----------

export async function listPeople(): Promise<Person[]> {
  const keys = (await (await store()).list('people')).filter((k) => k.endsWith('.json'))
  const people = await Promise.all(keys.map((k) => getJson<Person>(k)))
  return people.filter((p): p is Person => !!p).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export async function getPerson(id: string) {
  if (!validId(id)) return null
  return getJson<Person>(personKey(id))
}

export async function savePerson(p: Person) {
  p.updatedAt = now()
  await putJson(personKey(p.id), p)
}

export async function createPerson(input: Pick<Person, 'name' | 'callName' | 'about' | 'language' | 'voice'>) {
  const p: Person = {
    id: newId(),
    linkId: newId(18),
    createdAt: now(),
    updatedAt: now(),
    topics: [],
    ...input,
  }
  await putJson(linkKey(p.linkId), { personId: p.id })
  await savePerson(p)
  return p
}

export async function rotateLink(p: Person) {
  const old = p.linkId
  p.linkId = newId(18)
  await putJson(linkKey(p.linkId), { personId: p.id })
  await savePerson(p)
  await (await store()).remove([linkKey(old)])
  return p
}

export async function personForLink(linkId: unknown): Promise<Person | null> {
  if (!validId(linkId)) return null
  const ref = await getJson<{ personId: string }>(linkKey(linkId))
  if (!ref) return null
  const p = await getPerson(ref.personId)
  // A rotated link must stop working even if its pointer file lingers.
  return p && p.linkId === linkId ? p : null
}

export async function getStory(pid: string) {
  return (await getText(storyKey(pid))) || ''
}

export async function saveStory(pid: string, md: string) {
  await putText(storyKey(pid), md)
}

// ---------- sessions ----------

export async function getSession(pid: string, sid: string) {
  if (!validId(pid) || !validId(sid)) return null
  return getJson<Session>(sessionKey(pid, sid))
}

export async function saveSession(s: Session) {
  await putJson(sessionKey(s.personId, s.id), s)
}

export async function listSessions(pid: string): Promise<Session[]> {
  const keys = (await (await store()).list(`people/${pid}/sessions`)).filter((k) => k.endsWith('.json'))
  const out: Session[] = []
  // Small batches keep a big archive from opening hundreds of sockets at once.
  for (let i = 0; i < keys.length; i += 16) {
    const batch = await Promise.all(keys.slice(i, i + 16).map((k) => getJson<Session>(k)))
    out.push(...batch.filter((s): s is Session => !!s))
  }
  return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
}

/** Sessions that actually contain conversation, newest first. */
export function meaningful(sessions: Session[]) {
  return sessions.filter((s) => !s.hiddenAt && s.turns.some((t) => t.role === 'storyteller' && t.text.trim().length > 0))
}

export function sessionStats(s: Session) {
  const words = s.turns
    .filter((t) => t.role === 'storyteller')
    .reduce((n, t) => n + t.text.split(/\s+/).filter(Boolean).length, 0)
  return { words, minutes: Math.max(0, Math.round(s.durationSec / 60)) }
}

export function audioChunkKey(sid: string, seg: number, seq: number, ext: string) {
  return `audio/${sid}/chunks/${String(seg).padStart(3, '0')}-${String(seq).padStart(5, '0')}.${ext}`
}

export function audioPartKey(sid: string, seg: number, ext: string) {
  return `audio/${sid}/part-${String(seg).padStart(3, '0')}.${ext}`
}

/** Chunk keys grouped by segment, each group in recording order. */
export async function listAudioChunks(sid: string) {
  const keys = (await (await store()).list(`audio/${sid}/chunks`)).filter((k) => /\/\d{3}-\d{5}\.\w+$/.test(k)).sort()
  const groups = new Map<number, string[]>()
  for (const k of keys) {
    const seg = Number(k.split('/').pop()!.slice(0, 3))
    if (!groups.has(seg)) groups.set(seg, [])
    groups.get(seg)!.push(k)
  }
  return Array.from(groups.entries()).sort((a, b) => a[0] - b[0])
}

/**
 * Merges a transcript snapshot from the browser into the stored session.
 * The browser is the source of truth for ordering, but we never let a save
 * shrink the transcript: turns the server already has are kept.
 */
export function mergeTurns(existing: Turn[], incoming: Turn[]): Turn[] {
  const byId = new Map(existing.map((t) => [t.id, t]))
  const merged: Turn[] = []
  const seen = new Set<string>()
  for (const t of incoming) {
    const prev = byId.get(t.id)
    const text = t.text.trim() || prev?.text || ''
    merged.push({ ...t, text })
    seen.add(t.id)
  }
  // Anything the server had that the browser no longer reports (e.g. after a
  // reconnect wiped local state) is kept, in its original position by time.
  for (const t of existing) if (!seen.has(t.id)) merged.push(t)
  return merged.sort((a, b) => a.at.localeCompare(b.at))
}

export function cleanTurns(raw: unknown): Turn[] {
  if (!Array.isArray(raw)) return []
  const out: Turn[] = []
  for (const r of raw.slice(0, 5000)) {
    if (!r || typeof r !== 'object') continue
    const { id, role, text, at } = r as Record<string, unknown>
    if (typeof id !== 'string' || id.length > 100) continue
    if (role !== 'storyteller' && role !== 'interviewer') continue
    if (typeof text !== 'string') continue
    const when = typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : now()
    out.push({ id, role, text: text.slice(0, 20000), at: when })
  }
  return out
}
