import Link from 'next/link'
import { notFound } from 'next/navigation'
import { after } from 'next/server'
import { getPerson, getStory, listSessions, meaningful, sessionStats } from '@/lib/db'
import { isStale, sweepStale } from '@/lib/process'
import { ago, fmtDate, fmtMinutes } from '@/lib/format'
import { appOrigin } from '@/lib/origin'
import { Markdown } from '@/components/markdown'
import { CopyButton, ShareButton } from '@/components/copy-button'
import { ConfirmSubmit } from '@/components/confirm-submit'
import { PersonFields } from '@/components/person-fields'
import { addTopicAction, rotateLinkAction, saveStoryAction, toggleTopicAction, updatePersonAction } from '../../actions'

type Tab = 'conversations' | 'story' | 'topics' | 'settings'

export default async function PersonPage({
  params,
  searchParams,
}: {
  params: Promise<{ pid: string }>
  searchParams: Promise<Record<string, string | undefined>>
}) {
  const { pid } = await params
  const q = await searchParams
  const p = await getPerson(pid)
  if (!p) notFound()
  const tab: Tab = (['conversations', 'story', 'topics', 'settings'] as const).find((t) => t === q.tab) || 'conversations'
  const all = await listSessions(p.id)
  if (all.some(isStale)) after(() => sweepStale(all).then(() => undefined))
  const sessions = meaningful(all)
  const hidden = all.filter((s) => s.hiddenAt)
  const link = `${await appOrigin()}/t/${p.linkId}`
  const totalSec = sessions.reduce((n, s) => n + s.durationSec, 0)
  const words = sessions.reduce((n, s) => n + sessionStats(s).words, 0)

  return (
    <main>
      <div className="crumbs">
        <Link href="/family">Storytellers</Link> /
      </div>
      <div className="row">
        <h1 style={{ margin: 0 }}>{p.name}</h1>
        <span className="spacer" />
        <a className="btn small" href={`/t/${p.linkId}`} target="_blank" rel="noreferrer">
          Open their talk page ↗
        </a>
      </div>
      <div className="stats" style={{ marginTop: 6 }}>
        <span>
          <b>{sessions.length}</b> conversations
        </span>
        <span>
          <b>{fmtMinutes(totalSec)}</b> recorded
        </span>
        <span>
          <b>{words.toLocaleString()}</b> words in their own voice
        </span>
      </div>

      <nav className="tabs">
        {(
          [
            ['conversations', 'Conversations'],
            ['story', 'Life story'],
            ['topics', `Ask about${p.topics.filter((t) => !t.coveredAt).length ? ` (${p.topics.filter((t) => !t.coveredAt).length})` : ''}`],
            ['settings', 'Settings & link'],
          ] as const
        ).map(([k, label]) => (
          <Link key={k} href={`/family/p/${p.id}?tab=${k}`} className={tab === k ? 'on' : ''}>
            {label}
          </Link>
        ))}
      </nav>

      {tab === 'conversations' && (
        <>
          {(q.welcome || sessions.length === 0) && <SetupCard link={link} name={p.name} callName={p.callName} />}
          {sessions.length > 0 && (
            <div>
              {sessions.map((s) => {
                const st = sessionStats(s)
                return (
                  <Link key={s.id} href={`/family/p/${p.id}/s/${s.id}`} className="session-row">
                    <h3>
                      {s.title || (s.status === 'live' ? 'Conversation in progress' : 'Untitled conversation')}
                      {s.status === 'live' && <span className="pill live">{isStale(s) ? 'wrapping up' : 'live'}</span>}
                      {s.status === 'failed' && <span className="pill failed">summary failed</span>}
                      {s.status === 'ended' && <span className="pill">summarising…</span>}
                    </h3>
                    <span className="meta">
                      {fmtDate(s.startedAt)} · {fmtMinutes(s.durationSec)}
                    </span>
                    <p>{s.summary || `${st.words} words so far.`}</p>
                  </Link>
                )
              })}
            </div>
          )}
          {hidden.length > 0 && (
            <details style={{ marginTop: 24 }}>
              <summary className="muted small">{hidden.length} hidden conversation(s)</summary>
              {hidden.map((s) => (
                <Link key={s.id} href={`/family/p/${p.id}/s/${s.id}`} className="session-row">
                  <h3>{s.title || 'Untitled'}</h3>
                  <span className="meta">{fmtDate(s.startedAt)}</span>
                </Link>
              ))}
            </details>
          )}
        </>
      )}

      {tab === 'story' && <StoryTab pid={p.id} name={p.name} story={await getStory(p.id)} edit={q.edit === '1'} saved={!!q.saved} />}

      {tab === 'topics' && (
        <div>
          <p className="muted">
            Things you&apos;d love {p.callName} to talk about. The interviewer weaves them in naturally, one at a time, and ticks them off once they come up.
          </p>
          <form action={addTopicAction} className="row" style={{ margin: '14px 0 8px' }}>
            <input type="hidden" name="pid" value={p.id} />
            <input type="text" name="text" placeholder="e.g. How he met Mom, or what his father was like" style={{ flex: '1 1 320px' }} required maxLength={500} />
            <button className="btn primary" type="submit">
              Add
            </button>
          </form>
          {p.topics.length === 0 ? (
            <p className="muted small">Nothing added yet.</p>
          ) : (
            <ul className="topics">
              {[...p.topics.filter((t) => !t.coveredAt), ...p.topics.filter((t) => t.coveredAt)].map((t) => (
                <li key={t.id} className={t.coveredAt ? 'done' : ''}>
                  <span className="t">
                    {t.text}
                    {t.coveredAt && (
                      <span className="muted small">
                        {' '}
                        ·{' '}
                        {t.coveredIn ? <Link href={`/family/p/${p.id}/s/${t.coveredIn}`}>talked about {ago(t.coveredAt)}</Link> : `marked done ${ago(t.coveredAt)}`}
                      </span>
                    )}
                  </span>
                  <form action={toggleTopicAction}>
                    <input type="hidden" name="pid" value={p.id} />
                    <input type="hidden" name="id" value={t.id} />
                    <button className="btn small quiet" type="submit">
                      {t.coveredAt ? 'Ask again' : 'Mark done'}
                    </button>
                  </form>
                  <form action={toggleTopicAction}>
                    <input type="hidden" name="pid" value={p.id} />
                    <input type="hidden" name="id" value={t.id} />
                    <input type="hidden" name="remove" value="1" />
                    <button className="btn small quiet" type="submit" aria-label="Remove">
                      ✕
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'settings' && (
        <div>
          <div className="card">
            <h2>{p.callName}&apos;s personal link</h2>
            <p className="muted small">Anyone with this link can talk as {p.callName}, but can&apos;t see past conversations. Make a new one if it ever gets shared by mistake.</p>
            <div className="linkbox">
              <code>{link}</code>
              <CopyButton text={link} />
              <ShareButton url={link} title={`For ${p.callName}: tell me a story`} />
            </div>
            {q.rotated && <p className="small" style={{ marginTop: 10, color: 'var(--ok)' }}>New link made. The old one no longer works.</p>}
            <form action={rotateLinkAction} style={{ marginTop: 14 }}>
              <input type="hidden" name="pid" value={p.id} />
              <ConfirmSubmit message={`Make a new link? The old one will stop working, and you'll need to send ${p.callName} the new one.`} className="btn small quiet">
                Make a new link
              </ConfirmSubmit>
            </form>
          </div>
          <form action={updatePersonAction} className="card">
            <h2>About {p.callName}</h2>
            <input type="hidden" name="pid" value={p.id} />
            <PersonFields p={p} />
            <div className="row">
              <button className="btn primary" type="submit">
                Save
              </button>
              {q.saved && <span style={{ color: 'var(--ok)' }}>Saved. Takes effect next conversation.</span>}
            </div>
          </form>
        </div>
      )}
    </main>
  )
}

function SetupCard({ link, name, callName }: { link: string; name: string; callName: string }) {
  return (
    <div className="card" style={{ marginBottom: 24, borderColor: 'var(--accent)' }}>
      <h2>Get {callName} started</h2>
      <ol style={{ paddingLeft: '1.2em', margin: '0.4em 0 1em' }}>
        <li style={{ marginBottom: 8 }}>
          <b>Send {callName} this link</b> by text or email. It&apos;s theirs alone; no password needed.
          <div className="linkbox" style={{ marginTop: 8 }}>
            <code>{link}</code>
            <CopyButton text={link} />
            <ShareButton url={link} title={`For ${callName}: tell me a story`} />
          </div>
        </li>
        <li style={{ marginBottom: 8 }}>
          <b>Open it in Safari (iPhone/iPad) or Chrome (Android)</b>, press the big <i>Start talking</i> button and tap <i>Allow</i> for the microphone. If the link opens inside WhatsApp or Messages, use “Open in Safari”.
        </li>
        <li style={{ marginBottom: 8 }}>
          <b>Make it one tap next time:</b> in Safari, tap Share → <i>Add to Home Screen</i>. Now there&apos;s a “Stories” icon on their phone.
        </li>
        <li>
          Optional: add a few things you&apos;d like asked about under <b>Ask about</b>, and some background under <b>Settings</b>. The interviewer reads both before every conversation.
        </li>
      </ol>
      <p className="muted small" style={{ margin: 0 }}>
        Tip: try it yourself first with <a href={link} target="_blank" rel="noreferrer">the link</a>, pretending to be {name}. You can hide test conversations afterwards.
      </p>
    </div>
  )
}

function StoryTab({ pid, name, story, edit, saved }: { pid: string; name: string; story: string; edit: boolean; saved: boolean }) {
  if (edit) {
    return (
      <form action={saveStoryAction}>
        <input type="hidden" name="pid" value={pid} />
        <p className="muted small">
          These notes are what the interviewer reads before each conversation, and they&apos;re rewritten after each one. Fix a misspelled name or wrong date here and it sticks.
        </p>
        <textarea name="story" defaultValue={story} style={{ minHeight: '60vh', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: '0.92rem' }} />
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn primary" type="submit">
            Save
          </button>
          <Link className="btn quiet" href={`/family/p/${pid}?tab=story`}>
            Cancel
          </Link>
        </div>
      </form>
    )
  }
  return (
    <div>
      <div className="row" style={{ marginBottom: 12 }}>
        <p className="muted small" style={{ margin: 0, flex: 1 }}>
          Built up automatically from every conversation. Facts as {name} told them.
        </p>
        {saved && <span style={{ color: 'var(--ok)' }}>Saved.</span>}
        <Link className="btn small" href={`/family/p/${pid}?tab=story&edit=1`}>
          Edit
        </Link>
      </div>
      <div className="card">{story.trim() ? <Markdown text={story} /> : <p className="muted">Nothing yet. After the first conversation, a running life story appears here: people, places, the timeline, the stories told, and threads to follow up.</p>}</div>
    </div>
  )
}
