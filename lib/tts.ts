'use client'

/**
 * Speaks text with the browser's built-in voice and resolves when it finishes.
 *
 * This is the fallback for when the hosted voice (`/api/tts`) is unavailable.
 * A storyteller who cannot hear the question cannot answer it, so a robotic
 * voice is far better than stopping the conversation.
 *
 * Resolves `true` if the browser spoke, `false` if it could not (no
 * speechSynthesis support, or the engine never started). Never rejects.
 */
export function speakWithBrowserVoice(text: string, options?: { onStart?: () => void }): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      if (typeof window === 'undefined' || !('speechSynthesis' in window) || !text.trim()) {
        resolve(false)
        return
      }
      const synth = window.speechSynthesis
      const utterance = new SpeechSynthesisUtterance(text)
      // Slightly slower than default: easier to follow for an older listener.
      utterance.rate = 0.95
      utterance.pitch = 1
      let settled = false
      let started = false
      let startGuard = 0
      let endGuard = 0
      const settle = (value: boolean) => {
        if (settled) return
        settled = true
        window.clearTimeout(startGuard)
        window.clearTimeout(endGuard)
        resolve(value)
      }
      // Some engines silently never start (no voices installed, tab hidden).
      startGuard = window.setTimeout(() => {
        if (!started) {
          try {
            synth.cancel()
          } catch {}
          settle(false)
        }
      }, 4000)
      // Roughly 150 words a minute, generously padded, so a stuck engine
      // cannot hold the conversation hostage.
      const words = text.trim().split(/\s+/).length
      endGuard = window.setTimeout(() => settle(started), Math.max(8000, words * 600 + 5000))
      utterance.onstart = () => {
        started = true
        try {
          options?.onStart?.()
        } catch {}
      }
      utterance.onend = () => settle(true)
      utterance.onerror = () => settle(started)
      synth.cancel()
      synth.speak(utterance)
    } catch {
      resolve(false)
    }
  })
}

/** Stops any browser-voice speech in progress (used when the user skips ahead). */
export function cancelBrowserVoice() {
  try {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel()
    }
  } catch {}
}
