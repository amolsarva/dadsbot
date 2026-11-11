import { redirect } from 'next/navigation'
import { familyPasscodeConfigured, isFamily } from '@/lib/auth'

export const dynamic = 'force-dynamic'

export default async function Home({ searchParams }: { searchParams: Promise<{ e?: string }> }) {
  if (await isFamily()) redirect('/family')
  const { e } = await searchParams
  const configured = familyPasscodeConfigured()
  return (
    <main className="shell" style={{ maxWidth: 520, paddingTop: '12vh' }}>
      <div className="row" style={{ marginBottom: 20 }}>
        <span className="brand">
          <span className="brand-mark" /> Dadsbot
        </span>
      </div>
      <h1>Keep the stories.</h1>
      <p className="muted" style={{ fontSize: '1.15rem' }}>
        A patient interviewer your parent can simply talk to. Every conversation is recorded, transcribed, and woven into their life story for the family.
      </p>
      <div className="card" style={{ marginTop: 28 }}>
        {configured ? (
          <form method="post" action="/api/family/login">
            <div className="field">
              <label htmlFor="passcode">Family passcode</label>
              <input id="passcode" name="passcode" type="password" autoComplete="current-password" autoFocus required />
              {e === 'wrong' && <p className="error-text small" style={{ marginTop: 6 }}>That passcode didn&apos;t match.</p>}
              {e === 'slow' && <p className="error-text small" style={{ marginTop: 6 }}>Too many tries. Wait a few minutes.</p>}
            </div>
            <button className="btn primary" type="submit">
              Sign in
            </button>
          </form>
        ) : (
          <p>
            Set <code>FAMILY_PASSCODE</code> in the environment to turn on family sign-in.
          </p>
        )}
      </div>
      <p className="muted small" style={{ marginTop: 18 }}>
        Storytellers don&apos;t sign in here. They use the personal link the family sends them.
      </p>
    </main>
  )
}
