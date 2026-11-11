'use client'
import { useState } from 'react'

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="btn small"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text)
        } catch {
          const ta = document.createElement('textarea')
          ta.value = text
          document.body.appendChild(ta)
          ta.select()
          document.execCommand('copy')
          ta.remove()
        }
        setDone(true)
        setTimeout(() => setDone(false), 1800)
      }}
    >
      {done ? 'Copied ✓' : label}
    </button>
  )
}

export function ShareButton({ url, title }: { url: string; title: string }) {
  return (
    <button
      type="button"
      className="btn small"
      onClick={async () => {
        if (navigator.share) {
          try {
            await navigator.share({ title, url })
          } catch {}
        } else {
          location.href = `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(url)}`
        }
      }}
    >
      Send…
    </button>
  )
}
