import Link from 'next/link'
import { createPersonAction } from '../actions'
import { PersonFields } from '@/components/person-fields'

export default function NewPerson() {
  return (
    <main style={{ maxWidth: 760 }}>
      <div className="crumbs">
        <Link href="/family">Storytellers</Link> /
      </div>
      <h1>Add a storyteller</h1>
      <p className="muted">You can change any of this later.</p>
      <form action={createPersonAction} className="card" style={{ marginTop: 18 }}>
        <PersonFields />
        <button className="btn primary" type="submit">
          Create and get their link
        </button>
      </form>
    </main>
  )
}
