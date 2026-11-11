import { VOICES, type Person } from '@/lib/db'

const VOICE_NOTES: Record<string, string> = {
  marin: 'warm, natural (recommended)',
  cedar: 'calm, deeper',
  sage: 'gentle, soft',
  coral: 'bright, friendly',
  verse: 'expressive',
  ash: 'clear, even',
  ballad: 'soft, British-leaning',
  alloy: 'neutral',
  shimmer: 'light',
  echo: 'steady',
}

export function PersonFields({ p }: { p?: Person }) {
  return (
    <>
      <div className="two-col">
        <div className="field">
          <label htmlFor="name">Their name</label>
          <input id="name" name="name" type="text" required defaultValue={p?.name} placeholder="e.g. Raj Sarva" />
        </div>
        <div className="field">
          <label htmlFor="callName">
            What should the interviewer call them? <span className="hint">(said out loud)</span>
          </label>
          <input id="callName" name="callName" type="text" defaultValue={p?.callName} placeholder="e.g. Dad, Nanna, Raj" />
        </div>
      </div>
      <div className="field">
        <label htmlFor="about">
          Background for the interviewer <span className="hint">(optional, but it makes the first conversation much better)</span>
        </label>
        <textarea
          id="about"
          name="about"
          defaultValue={p?.about}
          placeholder={
            'Where they grew up, family names, their work, things to ask about, subjects to avoid.\n\ne.g. Born 1948 in Machilipatnam, India. Father was a doctor. Moved to New York in 1972. Three sisters: Shyla, Ranjani and the youngest. Please don\'t bring up his brother\'s illness unless he does.'
          }
          style={{ minHeight: '10em' }}
        />
      </div>
      <div className="two-col">
        <div className="field">
          <label htmlFor="language">
            Language <span className="hint">(optional)</span>
          </label>
          <input id="language" name="language" type="text" defaultValue={p?.language} placeholder="e.g. English, sometimes Telugu words" />
        </div>
        <div className="field">
          <label htmlFor="voice">Interviewer&apos;s voice</label>
          <select id="voice" name="voice" defaultValue={p?.voice || 'marin'}>
            {VOICES.map((v) => (
              <option key={v} value={v}>
                {v[0].toUpperCase() + v.slice(1)}: {VOICE_NOTES[v]}
              </option>
            ))}
          </select>
        </div>
      </div>
    </>
  )
}
