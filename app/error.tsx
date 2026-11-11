'use client'
export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="shell" style={{ paddingTop: '15vh', textAlign: 'center' }}>
      <h1>Something went wrong</h1>
      <p className="muted">Nothing has been lost. Please try again.</p>
      <button className="btn primary" onClick={reset}>
        Try again
      </button>
    </main>
  )
}
