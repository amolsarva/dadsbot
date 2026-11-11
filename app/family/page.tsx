import Link from 'next/link'
import { listPeople, listSessions, meaningful } from '@/lib/db'
import { ago, fmtMinutes } from '@/lib/format'

export default async function FamilyHome() {
  const people = await listPeople()
  const rows = await Promise.all(
    people.map(async (p) => {
      const sessions = meaningful(await listSessions(p.id))
      const secs = sessions.reduce((n, s) => n + s.durationSec, 0)
      return { p, count: sessions.length, secs, last: sessions[0], live: sessions.some((s) => s.status === 'live') }
    }),
  )
  return (
    <main>
      <div className="row" style={{ marginBottom: 20 }}>
        <h1 style={{ margin: 0 }}>Storytellers</h1>
        <span className="spacer" />
        <Link className="btn primary" href="/family/new">
          + Add a storyteller
        </Link>
      </div>
      {rows.length === 0 ? (
        <div className="card empty">
          <h2>Start with one person</h2>
          <p>Add the parent or grandparent whose stories you want to keep. You&apos;ll get a personal link to send them: no app, no password.</p>
          <Link className="btn primary" href="/family/new">
            Add a storyteller
          </Link>
        </div>
      ) : (
        <div className="grid">
          {rows.map(({ p, count, secs, last, live }) => (
            <Link key={p.id} href={`/family/p/${p.id}`} className="card person-card">
              <h2>
                {p.name}
                {live && <span className="pill live">talking now</span>}
              </h2>
              <div className="stats">
                <span>
                  <b>{count}</b> conversation{count === 1 ? '' : 's'}
                </span>
                <span>
                  <b>{fmtMinutes(secs)}</b> recorded
                </span>
              </div>
              <p className="muted small" style={{ marginTop: 10, marginBottom: 0 }}>
                {last ? `Last talked ${ago(last.startedAt)}${last.title ? `: “${last.title}”` : ''}` : 'No conversations yet. Send them their link.'}
              </p>
            </Link>
          ))}
        </div>
      )}
    </main>
  )
}
