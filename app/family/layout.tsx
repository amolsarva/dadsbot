import Link from 'next/link'
import { redirect } from 'next/navigation'
import { isFamily } from '@/lib/auth'

export const dynamic = 'force-dynamic'

export default async function FamilyLayout({ children }: { children: React.ReactNode }) {
  if (!(await isFamily())) redirect('/')
  return (
    <div className="shell">
      <header className="topbar">
        <Link href="/family" className="brand">
          <span className="brand-mark" /> Dadsbot
        </Link>
        <form method="post" action="/api/family/logout">
          <button className="btn quiet small" type="submit">
            Sign out
          </button>
        </form>
      </header>
      {children}
    </div>
  )
}
