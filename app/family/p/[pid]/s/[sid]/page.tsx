import Link from 'next/link'
import { notFound } from 'next/navigation'
import { getPerson, getSession, sessionStats } from '@/lib/db'
import { isStale } from '@/lib/process'
import { fmtDate, fmtMinutes, fmtTime } from '@/lib/format'
import { CopyButton } from '@/components/copy-button'
import { ConfirmSubmit } from '@/components/confirm-submit'
import { finishNowAction, hideSessionAction, reprocessAction } from '../../../../actions'

export default async function SessionPage({ params, searchParams }: { params: Promise<{ pid: string; sid: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { pid, sid } = await params
  const q = await searchParams
  const [p, s] = await Promise.all([getPerson(pid), getSession(pid, sid)])
  if (!p || !s) notFound()
  const st = sessionStats(s)
  const turns = s.turns.filter((t) => t.text.trim())
  const plain = [
    `${s.title || 'Conversation'} (${fmtDate(s.startedAt)})`,
    '',
    ...(s.summary ? [s.summary, ''] : []),
    ...turns.map((t) => `${t.role === 'storyteller' ? p.callName : 'Interviewer'}: ${t.text.trim()}`),
  ].join('\n')
  const parts = s.audio?.parts || []
  const audioUrl = (i: number, dl = false) => `/api/family/audio?pid=${pid}&sid=${sid}&part=${i}${dl ? '&download=1' : ''}`

  return (
    <main>
      <div className="crumbs">
        <Link href="/family">Storytellers</Link> / <Link href={`/family/p/${pid}`}>{p.name}</Link> /
      </div>
      <h1>{s.title || (s.status === 'live' ? 'Conversation in progress' : 'Untitled conversation')}</h1>
      <div className="stats">
        <span>
          {fmtDate(s.startedAt)}, {fmtTime(s.startedAt)}
        </span>
        <span>
          <b>{fmtMinutes(s.durationSec)}</b>
        </span>
        <span>
          <b>{st.words.toLocaleString()}</b> words from {p.callName}
        </span>
        {s.hiddenAt && <span className="pill">hidden</span>}
      </div>

      {s.status === 'live' && (
        <div className="card" style={{ marginTop: 18 }}>
          <p style={{ margin: 0 }}>
            {isStale(s) ? 'This conversation stopped without being finished (the page was probably closed). ' : `${p.callName} may still be talking. This page shows what's been saved so far. `}
          </p>
          <form action={finishNowAction} style={{ marginTop: 10 }}>
            <input type="hidden" name="pid" value={pid} />
            <input type="hidden" name="sid" value={sid} />
            <button className="btn small" type="submit">
              Finish and summarise it now
            </button>
          </form>
        </div>
      )}
      {(s.status === 'ended' || q.processing) && s.status !== 'processed' && s.status !== 'failed' && (
        <p className="muted" style={{ marginTop: 16 }}>
          Writing the summary and updating the life story. This takes about a minute; refresh to see it.
        </p>
      )}
      {s.status === 'failed' && (
        <div className="card" style={{ marginTop: 18 }}>
          <p className="error-text" style={{ marginTop: 0 }}>
            The summary couldn&apos;t be written. The transcript and recording are safe.
          </p>
          <p className="muted small">{s.processError}</p>
        </div>
      )}

      {s.summary && (
        <div className="card" style={{ marginTop: 18 }}>
          <p style={{ fontSize: '1.08rem', marginBottom: s.highlights?.length ? 12 : 0 }}>{s.summary}</p>
          {!!s.highlights?.length && (
            <ul className="highlights" style={{ margin: 0 }}>
              {s.highlights.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {parts.length > 0 && (
        <div className="card">
          <h3>Recording</h3>
          {parts.map((part, i) => (
            <div key={part.key}>
              {parts.length > 1 && <div className="muted small">Part {i + 1}</div>}
              <audio controls preload="metadata" src={audioUrl(i)} />
              <a className="small" href={audioUrl(i, true)}>
                Download ({(part.bytes / 1_048_576).toFixed(1)} MB)
              </a>
            </div>
          ))}
        </div>
      )}
      {parts.length === 0 && s.status !== 'live' && s.audio && <p className="muted small">The recording is still being put together.</p>}

      <div className="row" style={{ marginTop: 28 }}>
        <h2 style={{ margin: 0 }}>Transcript</h2>
        <span className="spacer" />
        <CopyButton text={plain} label="Copy transcript" />
      </div>
      {turns.length === 0 ? (
        <p className="muted">Nothing was said in this conversation.</p>
      ) : (
        <div className="transcript">
          {turns.map((t) => (
            <div key={t.id} className={`line ${t.role}`}>
              <div className="who">{t.role === 'storyteller' ? p.callName : 'Interviewer'}</div>
              <div className="text">{t.text}</div>
            </div>
          ))}
        </div>
      )}

      <div className="row" style={{ marginTop: 40, borderTop: '1px solid var(--line)', paddingTop: 18 }}>
        {s.status !== 'live' && (
          <form action={reprocessAction}>
            <input type="hidden" name="pid" value={pid} />
            <input type="hidden" name="sid" value={sid} />
            <button className="btn small quiet" type="submit">
              Rewrite summary
            </button>
          </form>
        )}
        <form action={hideSessionAction}>
          <input type="hidden" name="pid" value={pid} />
          <input type="hidden" name="sid" value={sid} />
          {s.hiddenAt ? (
            <button className="btn small quiet" type="submit">
              Unhide
            </button>
          ) : (
            <ConfirmSubmit message="Hide this conversation from the list? (It's kept, not deleted, and you can unhide it.)" className="btn small quiet">
              Hide (e.g. a test)
            </ConfirmSubmit>
          )}
        </form>
      </div>
    </main>
  )
}
