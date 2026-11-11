import Link from 'next/link'
export default function NotFound() {
  return (
    <main className="shell" style={{ paddingTop: '15vh', textAlign: 'center' }}>
      <h1>Not found</h1>
      <p className="muted">That page doesn&apos;t exist.</p>
      <Link className="btn" href="/">
        Home
      </Link>
    </main>
  )
}
