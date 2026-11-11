import { store } from './store'
import {
  type Person,
  type Session,
  audioPartKey,
  getPerson,
  getSession,
  getStory,
  listAudioChunks,
  now,
  saveSession,
  savePerson,
  saveStory,
} from './db'
import { structured, SUMMARY_MODEL } from './openai'

/** A live session with no activity for this long is treated as ended (tab closed, phone died). */
export const STALE_AFTER_MS = 10 * 60_000

export function isStale(s: Session) {
  return s.status === 'live' && Date.now() - Date.parse(s.lastActivityAt) > STALE_AFTER_MS
}

/** Joins each recording segment's ~10s chunks into one playable file. Idempotent. */
export async function assembleAudio(s: Session) {
  if (!s.audio) return
  const st = await store()
  const groups = await listAudioChunks(s.id)
  if (!groups.length) return
  const parts: Array<{ key: string; bytes: number }> = []
  for (const [seg, keys] of groups) {
    const bufs: Buffer[] = []
    for (const k of keys) {
      const b = await st.get(k)
      if (b) bufs.push(b)
    }
    const all = Buffer.concat(bufs)
    if (!all.length) continue
    const key = audioPartKey(s.id, seg, s.audio.ext)
    await st.put(key, all, s.audio.mime)
    parts.push({ key, bytes: all.length })
  }
  s.audio.parts = parts
}

const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'summary', 'highlights', 'covered_topic_ids', 'story'],
  properties: {
    title: { type: 'string', description: 'A short, specific title for this conversation, max 8 words. E.g. "Growing up by the sea in Machilipatnam".' },
    summary: { type: 'string', description: '2-4 plain sentences, past tense, third person, what they talked about.' },
    highlights: {
      type: 'array',
      items: { type: 'string' },
      description: '3-6 specific facts or moments worth remembering, each one short sentence. Empty if nothing substantive was said.',
    },
    covered_topic_ids: { type: 'array', items: { type: 'string' }, description: 'IDs of family topics that were meaningfully discussed.' },
    story: {
      type: 'string',
      description: 'The complete, updated life-story notes in markdown (see instructions).',
    },
  },
} as const

type SummaryOut = { title: string; summary: string; highlights: string[]; covered_topic_ids: string[]; story: string }

function transcriptText(p: Person, s: Session) {
  return s.turns
    .filter((t) => t.text.trim())
    .map((t) => `${t.role === 'storyteller' ? p.callName : 'Interviewer'}: ${t.text.trim()}`)
    .join('\n')
}

export async function summarize(p: Person, s: Session, story: string): Promise<SummaryOut> {
  const open = p.topics.filter((t) => !t.coveredAt)
  const system = [
    `You keep the family archive for ${p.name} (called "${p.callName}"). After each recorded conversation you write a short summary and update the running life-story notes.`,
    '',
    'The life-story notes are what the interviewer reads before the next conversation, and what the family reads to see what has been captured. Rules for the notes:',
    '- Markdown with these sections, in order: "## People", "## Places", "## Life so far" (chronological, by life stage), "## Stories told" (one line per distinct story/anecdote, with enough detail to retell it), "## Threads to follow up" (specific open questions: names not yet given, stories started but not finished, gaps in the timeline).',
    '- MERGE: keep every fact already in the notes unless the storyteller clearly corrected it. Add new facts from this conversation. Remove follow-up threads that have now been answered.',
    '- Facts only, as told by the storyteller. Never invent. If something is uncertain or the transcript looks garbled, mark it "(unclear)". Spelling of names may be phonetic; keep the most likely spelling.',
    '- Write about them in the third person. Be concise: bullets, not prose paragraphs.',
    '- Ignore the interviewer\'s own statements unless the storyteller confirmed them.',
  ].join('\n')
  const user = [
    `# Background from the family\n${p.about || '(none)'}`,
    `# Current life-story notes\n${story.trim() || '(empty: this is the first conversation)'}`,
    `# Family topics not yet covered (id: text)\n${open.map((t) => `${t.id}: ${t.text}`).join('\n') || '(none)'}`,
    `# Transcript of this conversation (${new Date(s.startedAt).toDateString()})\n${transcriptText(p, s)}`,
  ].join('\n\n')
  return structured<SummaryOut>({ system, user, schemaName: 'conversation_summary', schema: SUMMARY_SCHEMA })
}

/**
 * Everything that happens after a conversation: audio assembled, summary and
 * life story updated, family topics ticked off. Safe to run more than once.
 */
export async function processSession(pid: string, sid: string, opts: { force?: boolean } = {}) {
  const s = await getSession(pid, sid)
  const p = await getPerson(pid)
  if (!s || !p) return null
  if (s.status === 'processed' && !opts.force) return s
  if (s.status === 'live') {
    s.status = 'ended'
    s.endedAt = s.endedAt || s.lastActivityAt
  }

  try {
    await assembleAudio(s)
  } catch (e) {
    console.error('[process] audio assembly failed', sid, e)
  }

  const said = s.turns.filter((t) => t.role === 'storyteller' && t.text.trim()).map((t) => t.text).join(' ')
  if (said.split(/\s+/).filter(Boolean).length < 8) {
    s.title = s.title || 'A short check-in'
    s.summary = s.summary || 'Not much was recorded in this conversation.'
    s.highlights = s.highlights || []
    s.status = 'processed'
    s.processedAt = now()
    await saveSession(s)
    return s
  }

  try {
    const story = await getStory(pid)
    const out = await summarize(p, s, story)
    // Re-read before writing: the session may have received a late transcript save.
    const latest = (await getSession(pid, sid)) || s
    latest.audio = s.audio
    latest.status = 'processed'
    latest.endedAt = latest.endedAt || s.endedAt || latest.lastActivityAt
    latest.title = out.title.trim()
    latest.summary = out.summary.trim()
    latest.highlights = out.highlights.map((h) => h.trim()).filter(Boolean)
    latest.processedAt = now()
    latest.processError = undefined
    latest.model = SUMMARY_MODEL()
    await saveSession(latest)
    if (out.story.trim().length > 40) await saveStory(pid, out.story.trim() + '\n')
    const covered = new Set(out.covered_topic_ids)
    let touched = false
    for (const t of p.topics) {
      if (!t.coveredAt && covered.has(t.id)) {
        t.coveredAt = now()
        t.coveredIn = sid
        touched = true
      }
    }
    if (touched) await savePerson(p)
    return latest
  } catch (e: any) {
    console.error('[process] summary failed', sid, e)
    s.status = 'failed'
    s.processError = String(e?.message || e).slice(0, 500)
    await saveSession(s)
    return s
  }
}

/** Finishes any conversation that was abandoned mid-way (closed tab, dead battery). */
export async function sweepStale(sessions: Session[]) {
  const stale = sessions.filter(isStale)
  for (const s of stale) await processSession(s.personId, s.id)
  return stale.length
}
