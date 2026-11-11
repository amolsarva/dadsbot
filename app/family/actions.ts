'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { isFamily } from '@/lib/auth'
import { VOICES, createPerson, getPerson, getSession, newId, now, rotateLink, savePerson, saveSession, saveStory } from '@/lib/db'
import { processSession } from '@/lib/process'

async function guard() {
  if (!(await isFamily())) redirect('/')
}

const str = (f: FormData, k: string, max = 4000) => String(f.get(k) || '').trim().slice(0, max)
const voice = (v: string) => ((VOICES as readonly string[]).includes(v) ? v : 'marin')

export async function createPersonAction(f: FormData) {
  await guard()
  const name = str(f, 'name', 120)
  if (!name) redirect('/family/new?e=name')
  const p = await createPerson({
    name,
    callName: str(f, 'callName', 60) || name.split(' ')[0],
    about: str(f, 'about'),
    language: str(f, 'language', 200),
    voice: voice(str(f, 'voice')),
  })
  redirect(`/family/p/${p.id}?welcome=1`)
}

export async function updatePersonAction(f: FormData) {
  await guard()
  const p = await getPerson(str(f, 'pid'))
  if (!p) redirect('/family')
  p.name = str(f, 'name', 120) || p.name
  p.callName = str(f, 'callName', 60) || p.callName
  p.about = str(f, 'about')
  p.language = str(f, 'language', 200)
  p.voice = voice(str(f, 'voice'))
  await savePerson(p)
  revalidatePath(`/family/p/${p.id}`)
  redirect(`/family/p/${p.id}?tab=settings&saved=1`)
}

export async function rotateLinkAction(f: FormData) {
  await guard()
  const p = await getPerson(str(f, 'pid'))
  if (!p) redirect('/family')
  await rotateLink(p)
  redirect(`/family/p/${p.id}?tab=settings&rotated=1`)
}

export async function addTopicAction(f: FormData) {
  await guard()
  const p = await getPerson(str(f, 'pid'))
  const text = str(f, 'text', 500)
  if (!p) redirect('/family')
  if (text) {
    p.topics.push({ id: newId(6), text, addedAt: now() })
    await savePerson(p)
  }
  redirect(`/family/p/${p.id}?tab=topics`)
}

export async function toggleTopicAction(f: FormData) {
  await guard()
  const p = await getPerson(str(f, 'pid'))
  if (!p) redirect('/family')
  const id = str(f, 'id')
  const remove = str(f, 'remove') === '1'
  p.topics = remove
    ? p.topics.filter((t) => t.id !== id)
    : p.topics.map((t) => (t.id === id ? { ...t, coveredAt: t.coveredAt ? undefined : now(), coveredIn: undefined } : t))
  await savePerson(p)
  redirect(`/family/p/${p.id}?tab=topics`)
}

export async function saveStoryAction(f: FormData) {
  await guard()
  const p = await getPerson(str(f, 'pid'))
  if (!p) redirect('/family')
  await saveStory(p.id, String(f.get('story') || '').slice(0, 200_000))
  redirect(`/family/p/${p.id}?tab=story&saved=1`)
}

export async function reprocessAction(f: FormData) {
  await guard()
  const pid = str(f, 'pid')
  const sid = str(f, 'sid')
  const s = await getSession(pid, sid)
  if (!s) redirect(`/family/p/${pid}`)
  await processSession(pid, sid, { force: true })
  redirect(`/family/p/${pid}/s/${sid}`)
}

export async function hideSessionAction(f: FormData) {
  await guard()
  const pid = str(f, 'pid')
  const s = await getSession(pid, str(f, 'sid'))
  if (!s) redirect(`/family/p/${pid}`)
  s.hiddenAt = s.hiddenAt ? undefined : now()
  await saveSession(s)
  redirect(s.hiddenAt ? `/family/p/${pid}` : `/family/p/${pid}/s/${s.id}`)
}

export async function finishNowAction(f: FormData) {
  await guard()
  const pid = str(f, 'pid')
  const sid = str(f, 'sid')
  after(() => processSession(pid, sid).then(() => undefined))
  redirect(`/family/p/${pid}/s/${sid}?processing=1`)
}
