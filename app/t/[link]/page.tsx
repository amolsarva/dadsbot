import type { Metadata } from 'next'
import { personForLink } from '@/lib/db'
import Talk from './talk'

export const dynamic = 'force-dynamic'

export async function generateMetadata(): Promise<Metadata> {
  return { title: 'Tell me a story', appleWebApp: { title: 'Stories', statusBarStyle: 'default' } }
}

export default async function TalkPage({ params }: { params: Promise<{ link: string }> }) {
  const { link } = await params
  const person = await personForLink(link).catch(() => null)
  if (!person) {
    return (
      <main className="talk">
        <div className="talk-main">
          <div className="notice">
            <h2>This link isn&apos;t working</h2>
            <p>It may be old or mistyped. Please ask your family to send you a new one.</p>
          </div>
        </div>
      </main>
    )
  }
  return <Talk link={link} callName={person.callName} />
}
