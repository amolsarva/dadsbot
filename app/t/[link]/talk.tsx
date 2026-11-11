'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { TalkCall, type TalkState } from '@/lib/talk-client'

function greeting() {
  const h = new Date().getHours()
  if (h < 12) return 'Good morning'
  if (h < 17) return 'Good afternoon'
  return 'Good evening'
}

function fmtTime(sec: number) {
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function isiOS() {
  if (typeof navigator === 'undefined') return false
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

function inAppBrowser() {
  if (typeof navigator === 'undefined') return false
  return /FBAN|FBAV|Instagram|Line\/|WhatsApp|GSA\//i.test(navigator.userAgent)
}

export default function Talk({ link, callName }: { link: string; callName: string }) {
  const call = useMemo(() => new TalkCall(link), [link])
  const [s, setS] = useState<TalkState>(call.state)
  const [hello, setHello] = useState('Hello')
  const orbRef = useRef<HTMLDivElement>(null)

  useEffect(() => call.subscribe(setS), [call])
  useEffect(() => setHello(greeting()), [])

  // Drive the orb straight from the audio levels (no React re-render per frame).
  useEffect(() => {
    let raf = 0
    const loop = () => {
      const el = orbRef.current
      if (el) {
        const lvl = s.activity === 'speaking' ? call.outLevel : s.activity === 'hearing' || s.activity === 'listening' ? call.level : 0
        el.style.transform = `scale(${0.82 + Math.min(1, lvl) * 0.3})`
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [call, s.activity])

  // Spacebar = pause/continue on a computer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || s.phase !== 'live') return
      e.preventDefault()
      if (s.activity === 'paused') call.resume()
      else call.pause()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [call, s.phase, s.activity])

  const lastInterviewer = [...s.turns].reverse().find((t) => t.role === 'interviewer' && t.text.trim())
  const lastYours = [...s.turns].reverse().find((t) => t.role === 'storyteller' && t.text.trim())
  const told = s.turns.filter((t) => t.role === 'storyteller' && t.text.trim()).length

  // ------------------------------------------------------------ idle
  if (s.phase === 'idle' || (s.phase === 'starting' && s.turns.length === 0 && s.activity === 'connecting')) {
    const starting = s.phase === 'starting'
    return (
      <main className="talk">
        <div className="talk-top" />
        <div className="talk-main">
          <div>
            <h1>
              {hello}, {callName}.
            </h1>
          </div>
          <button className="start-btn" onClick={() => call.start()} disabled={starting} aria-label="Start talking">
            {starting ? 'One moment…' : 'Start talking'}
            {!starting && <small>Press here</small>}
          </button>
          <p className="lead">
            {starting
              ? isiOS()
                ? 'If your phone asks to use the microphone, press “Allow”.'
                : 'If asked to use the microphone, press “Allow”.'
              : "We'll just have a conversation. Talk as long as you like. Everything is saved."}
          </p>
          {inAppBrowser() && !starting && (
            <p className="hint">
              If this doesn&apos;t work, open the link in {isiOS() ? 'Safari' : 'Chrome'} instead.
            </p>
          )}
        </div>
      </main>
    )
  }

  // ------------------------------------------------------------ error
  if (s.phase === 'error' && s.error) {
    const e = s.error
    return (
      <main className="talk">
        <div className="talk-top" />
        <div className="talk-main">
          <div className="notice">
            {e.kind === 'mic-denied' ? (
              <>
                <h2>I can&apos;t hear you yet</h2>
                <p>The microphone is turned off for this page. To turn it on:</p>
                {isiOS() ? (
                  <ol>
                    <li>
                      Tap the <b>aA</b> button at the bottom (or top) of the screen, next to the web address.
                    </li>
                    <li>
                      Tap <b>Website Settings</b>, then set <b>Microphone</b> to <b>Allow</b>.
                    </li>
                    <li>Come back and press the button below.</li>
                  </ol>
                ) : (
                  <ol>
                    <li>Tap the small icon to the left of the web address (a lock or sliders).</li>
                    <li>
                      Find <b>Microphone</b> and choose <b>Allow</b>.
                    </li>
                    <li>Come back and press the button below.</li>
                  </ol>
                )}
              </>
            ) : e.kind === 'mic-missing' ? (
              <>
                <h2>No microphone found</h2>
                <p>Please check a microphone is connected, then try again.</p>
              </>
            ) : e.kind === 'unsupported' ? (
              <>
                <h2>Please open this in {isiOS() ? 'Safari' : 'Chrome'}</h2>
                <p>This app can&apos;t use the microphone here. Copy the link and open it in {isiOS() ? 'Safari' : 'Chrome'}.</p>
              </>
            ) : e.kind === 'link' ? (
              <>
                <h2>This link isn&apos;t working</h2>
                <p>Please ask your family to send you a new one.</p>
              </>
            ) : e.kind === 'busy' ? (
              <>
                <h2>Let&apos;s rest for today</h2>
                <p>{e.message}</p>
              </>
            ) : (
              <>
                <h2>We lost the connection</h2>
                <p>{told > 0 ? 'Everything you said so far is saved. ' : ''}Check you&apos;re connected to the internet or Wi-Fi, then press the button to carry on.</p>
              </>
            )}
          </div>
          {e.kind !== 'link' && e.kind !== 'busy' && (
            <div className="talk-controls">
              <button className="btn primary" onClick={() => (e.kind === 'mic-denied' ? location.reload() : call.retry())}>
                Try again
              </button>
              {told > 0 && (
                <button className="btn" onClick={() => call.finish()}>
                  Finish for today
                </button>
              )}
            </div>
          )}
        </div>
      </main>
    )
  }

  // ------------------------------------------------------------ done
  if (s.phase === 'finishing' || s.phase === 'done') {
    const done = s.phase === 'done'
    return (
      <main className="talk">
        <div className="talk-top" />
        <div className="talk-main">
          <h1>{done ? `Thank you, ${callName}.` : 'Saving…'}</h1>
          <p className="lead">
            {done
              ? told > 0
                ? 'Everything you shared today is saved for your family. Come back anytime to tell another story.'
                : 'Come back anytime you feel like telling a story.'
              : 'Just a moment while I put everything away safely.'}
          </p>
          {done && (
            <button className="btn primary" style={{ minHeight: 64, fontSize: '1.25rem', padding: '0.6em 2em' }} onClick={() => call.reset()}>
              Talk again
            </button>
          )}
        </div>
      </main>
    )
  }

  // ------------------------------------------------------------ live
  const paused = s.activity === 'paused'
  const word =
    s.activity === 'speaking'
      ? ''
      : s.activity === 'hearing'
        ? "I'm listening…"
        : s.activity === 'listening'
          ? 'Your turn. Take your time.'
          : s.activity === 'thinking'
            ? 'Thinking…'
            : s.activity === 'paused'
              ? 'Paused'
              : s.activity === 'reconnecting'
                ? 'Reconnecting…'
                : 'Getting ready…'
  const orbClass =
    s.activity === 'hearing' || s.activity === 'listening' ? 'orb you' : s.activity === 'speaking' ? 'orb' : s.activity === 'thinking' || s.activity === 'reconnecting' || s.activity === 'connecting' ? 'orb thinking' : 'orb idle'

  return (
    <main className="talk">
      <div className="talk-top">
        <span>{fmtTime(s.elapsedSec)}</span>
        <span className="saved-note" aria-live="polite">
          {s.savedAt && (
            <>
              <span className="saved-dot" /> Saved
            </>
          )}
        </span>
      </div>
      <div className="talk-main">
        <div className="orb-wrap" aria-hidden>
          <div ref={orbRef} className={orbClass} />
        </div>
        {word && <div className="status-word">{word}</div>}
        <div className="caption" aria-live="polite">
          {paused ? 'Press Continue when you’re ready.' : lastInterviewer?.text || ''}
        </div>
        {!paused && (s.hearing || lastYours) && <div className="caption yours">{s.hearing || lastYours?.text}</div>}
      </div>
      <div className="talk-controls">
        {paused ? (
          <button className="btn primary" onClick={() => call.resume()}>
            Continue
          </button>
        ) : (
          <button className="btn" onClick={() => call.pause()} disabled={s.activity === 'reconnecting'}>
            Pause
          </button>
        )}
        <button className="btn" onClick={() => call.finish()}>
          I&apos;m done for today
        </button>
      </div>
    </main>
  )
}
