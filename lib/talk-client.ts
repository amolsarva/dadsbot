/**
 * Browser side of a live conversation.
 *
 * Voice: OpenAI Realtime over WebRTC. The server mints a short-lived secret;
 * the browser connects straight to OpenAI, so audio latency is a phone call's,
 * and OpenAI's voice-activity detection decides when the storyteller is done
 * talking (no buttons to press per answer).
 *
 * Durability: the transcript is saved to our server a second or two after every
 * change, and the mixed recording (both voices) is uploaded in ~10s pieces, so
 * a dead battery or closed tab loses seconds, not the conversation.
 */

export type Turn = { id: string; role: 'storyteller' | 'interviewer'; text: string; at: string }
export type Activity = 'connecting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'paused' | 'reconnecting'
export type Phase = 'idle' | 'starting' | 'live' | 'finishing' | 'done' | 'error'

export type TalkErrorKind = 'mic-denied' | 'mic-missing' | 'unsupported' | 'link' | 'network' | 'server' | 'busy'

export class TalkError extends Error {
  constructor(
    public kind: TalkErrorKind,
    message: string,
  ) {
    super(message)
  }
}

export interface TalkState {
  phase: Phase
  activity: Activity
  turns: Turn[]
  /** Text the storyteller is saying right now (live, before it's final). */
  hearing: string
  elapsedSec: number
  savedAt: number | null
  error: TalkError | null
}

type Listener = (s: TalkState) => void

const CHUNK_MS = 10_000

function pickMime(): string {
  if (typeof MediaRecorder === 'undefined') return ''
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m
    } catch {}
  }
  return ''
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class TalkCall {
  state: TalkState = { phase: 'idle', activity: 'connecting', turns: [], hearing: '', elapsedSec: 0, savedAt: null, error: null }
  /** Mic loudness 0..1, read by the UI on animation frames. */
  level = 0
  /** Interviewer loudness 0..1. */
  outLevel = 0

  private listeners = new Set<Listener>()
  private sessionId: string | null = null
  private mic: MediaStream | null = null
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private audioEl: HTMLAudioElement
  private ctx: AudioContext | null = null
  private micAnalyser: AnalyserNode | null = null
  private outAnalyser: AnalyserNode | null = null
  private mixDest: MediaStreamAudioDestinationNode | null = null
  private remoteSource: MediaStreamAudioSourceNode | null = null
  private recorder: MediaRecorder | null = null
  private recMime = ''
  private segment = 0
  private uploads: Promise<void> = Promise.resolve()
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private tick: ReturnType<typeof setInterval> | null = null
  private raf = 0
  private wakeLock: any = null
  private ending = false
  private endAfterSpeech = false
  private paused = false
  private reconnects = 0
  private lastConnectedAt = 0
  private accumulatedSec = 0
  private intentionalClose = false

  constructor(private link: string) {
    this.audioEl = typeof Audio !== 'undefined' ? new Audio() : (null as any)
    if (this.audioEl) {
      this.audioEl.autoplay = true
      ;(this.audioEl as any).playsInline = true
    }
  }

  subscribe(fn: Listener) {
    this.listeners.add(fn)
    fn(this.state)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private set(patch: Partial<TalkState>) {
    this.state = { ...this.state, ...patch }
    for (const l of this.listeners) l(this.state)
  }

  // ---------------------------------------------------------------- start

  /** Must be called from a tap/click so iOS allows audio playback. */
  async start() {
    if (this.state.phase === 'starting' || this.state.phase === 'live') return
    this.ending = false
    this.endAfterSpeech = false
    this.set({ phase: 'starting', activity: 'connecting', error: null })

    // Unlock audio output inside the user gesture (iOS Safari requirement).
    try {
      this.ctx = this.ctx || new (window.AudioContext || (window as any).webkitAudioContext)()
      void this.ctx.resume()
      this.audioEl.muted = false
      void this.audioEl.play().catch(() => {})
    } catch {}

    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') {
        throw new TalkError('unsupported', 'This browser cannot use the microphone.')
      }
      if (!this.mic) {
        try {
          this.mic = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          })
        } catch (e: any) {
          if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') throw new TalkError('mic-denied', 'Microphone permission was not given.')
          if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError') throw new TalkError('mic-missing', 'No microphone was found.')
          throw new TalkError('unsupported', 'The microphone could not be started.')
        }
      }
      this.setupMeters()
      await this.connect(false)
      this.acquireWakeLock()
      document.addEventListener('visibilitychange', this.onVisibility)
      window.addEventListener('pagehide', this.onPageHide)
      this.tick = setInterval(() => this.set({ elapsedSec: this.elapsed() }), 1000)
    } catch (e: any) {
      this.teardownConnection()
      this.set({ phase: 'error', error: e instanceof TalkError ? e : new TalkError('network', String(e?.message || e)) })
    }
  }

  private elapsed() {
    return Math.round(this.accumulatedSec + (this.lastConnectedAt && !this.paused ? (Date.now() - this.lastConnectedAt) / 1000 : 0))
  }

  private async connect(resume: boolean) {
    let res: Response
    try {
      res = await fetch('/api/talk/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ link: this.link, resume: resume ? this.sessionId : undefined }),
      })
    } catch {
      throw new TalkError('network', 'Could not reach the server.')
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.ok) {
      const kind: TalkErrorKind = res.status === 404 ? 'link' : res.status === 429 ? 'busy' : 'server'
      throw new TalkError(kind, data.message || 'The server could not start the conversation.')
    }
    const isResume = resume && data.sessionId === this.sessionId
    this.sessionId = data.sessionId
    if (!isResume) this.set({ turns: data.turns || [] })
    this.segment = Math.max(this.segment, data.segment ?? 0)

    const pc = new RTCPeerConnection()
    this.pc = pc
    pc.ontrack = (ev) => {
      const stream = ev.streams[0] || new MediaStream([ev.track])
      this.audioEl.srcObject = stream
      void this.audioEl.play().catch(() => {})
      this.attachRemote(stream)
    }
    for (const t of this.mic!.getAudioTracks()) pc.addTrack(t, this.mic!)
    const dc = pc.createDataChannel('oai-events')
    this.dc = dc
    dc.onmessage = (ev) => {
      try {
        const e = JSON.parse(ev.data)
        if ((globalThis as any).__TALK_DEBUG && !/delta$/.test(e.type)) {
          const extra = e.type === 'response.done' ? JSON.stringify((e.response?.output || []).map((o: any) => o.type + ':' + (o.name || ''))) : ''
          console.info('[dbg]', e.type, extra)
        }
        this.onEvent(e)
      } catch {}
    }
    const opened = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new TalkError('network', 'Timed out connecting to the voice service.')), 20_000)
      dc.onopen = () => {
        clearTimeout(t)
        resolve()
      }
    })
    dc.onclose = () => {
      if (!this.intentionalClose && this.state.phase === 'live') void this.reconnect()
    }
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return
      if (pc.connectionState === 'failed') void this.reconnect()
      if (pc.connectionState === 'disconnected') {
        setTimeout(() => {
          if (pc === this.pc && pc.connectionState === 'disconnected') void this.reconnect()
        }, 4000)
      }
    }

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    let answer: Response
    try {
      answer = await fetch(`https://api.openai.com/v1/realtime/calls?model=${encodeURIComponent(data.model)}`, {
        method: 'POST',
        body: offer.sdp,
        headers: { Authorization: `Bearer ${data.secret}`, 'Content-Type': 'application/sdp' },
      })
    } catch {
      throw new TalkError('network', 'Could not reach the voice service.')
    }
    if (!answer.ok) throw new TalkError('server', `Voice service refused the call (${answer.status}).`)
    await pc.setRemoteDescription({ type: 'answer', sdp: await answer.text() })
    await opened

    this.intentionalClose = false
    this.lastConnectedAt = Date.now()
    this.startRecorder()
    this.set({ phase: 'live', activity: 'thinking' })
    // The interviewer speaks first: a greeting, or "sorry, we got cut off".
    this.send({ type: 'response.create' })
    void this.saveNow()
  }

  private async reconnect() {
    if (this.ending || this.state.activity === 'reconnecting') return
    if (this.reconnects >= 4) {
      this.teardownConnection()
      this.set({ phase: 'error', error: new TalkError('network', 'The connection was lost.') })
      return
    }
    this.reconnects++
    this.set({ activity: 'reconnecting' })
    this.accumulatedSec = this.elapsed()
    this.lastConnectedAt = 0
    this.teardownConnection()
    await sleep(800 * this.reconnects)
    try {
      await this.connect(true)
      this.reconnects = 0
    } catch {
      setTimeout(() => void this.reconnect(), 1500)
    }
  }

  /** User-initiated retry after an error, keeping the same conversation if there is one. */
  async retry() {
    this.reconnects = 0
    if (this.sessionId && this.mic) {
      this.set({ phase: 'starting', activity: 'reconnecting', error: null })
      try {
        await this.connect(true)
        this.tick = this.tick || setInterval(() => this.set({ elapsedSec: this.elapsed() }), 1000)
      } catch (e: any) {
        this.set({ phase: 'error', error: e instanceof TalkError ? e : new TalkError('network', String(e)) })
      }
    } else {
      await this.start()
    }
  }

  // ---------------------------------------------------------------- events

  private send(ev: object) {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(ev))
  }

  private upsertTurn(id: string, role: Turn['role'], patch: (t: Turn) => Turn | void) {
    const turns = this.state.turns.slice()
    let i = turns.findIndex((t) => t.id === id)
    if (i < 0) {
      turns.push({ id, role, text: '', at: new Date().toISOString() })
      i = turns.length - 1
    }
    const next = patch(turns[i])
    if (next) turns[i] = next
    this.set({ turns })
    this.scheduleSave()
  }

  private onEvent(ev: any) {
    switch (ev.type) {
      case 'conversation.item.added':
      case 'conversation.item.created': {
        const item = ev.item
        if (item?.type === 'message' && (item.role === 'user' || item.role === 'assistant')) {
          this.upsertTurn(item.id, item.role === 'user' ? 'storyteller' : 'interviewer', () => {})
        }
        break
      }
      case 'input_audio_buffer.speech_started':
        this.set({ activity: 'hearing', hearing: '' })
        break
      case 'input_audio_buffer.speech_stopped':
        this.set({ activity: 'thinking' })
        break
      case 'conversation.item.input_audio_transcription.delta':
        this.set({ hearing: this.state.hearing + (ev.delta || '') })
        break
      case 'conversation.item.input_audio_transcription.completed':
        this.upsertTurn(ev.item_id, 'storyteller', (t) => ({ ...t, text: String(ev.transcript || '').trim() }))
        this.set({ hearing: '' })
        break
      case 'conversation.item.input_audio_transcription.failed':
        this.upsertTurn(ev.item_id, 'storyteller', (t) => ({ ...t, text: t.text || '(could not transcribe this part; it is in the recording)' }))
        break
      case 'response.created':
        if (this.state.activity !== 'hearing') this.set({ activity: 'thinking' })
        break
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        this.upsertTurn(ev.item_id, 'interviewer', (t) => ({ ...t, text: t.text + (ev.delta || '') }))
        break
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        this.upsertTurn(ev.item_id, 'interviewer', (t) => ({ ...t, text: String(ev.transcript || t.text).trim() }))
        break
      case 'output_audio_buffer.started':
        this.set({ activity: 'speaking' })
        break
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        if (this.endAfterSpeech) {
          void this.finish()
          return
        }
        if (!this.paused && this.state.activity === 'speaking') this.set({ activity: 'listening' })
        break
      case 'response.done': {
        const outputs: any[] = ev.response?.output || []
        if (outputs.some((o) => o.type === 'function_call' && o.name === 'end_conversation')) {
          this.endAfterSpeech = true
          // If the goodbye already finished playing (or there was none), end now.
          if (this.state.activity !== 'speaking') setTimeout(() => void this.finish(), 1500)
          else setTimeout(() => void this.finish(), 15_000)
        } else if (this.state.activity === 'thinking') {
          // A response with no audio (rare). Go back to listening.
          setTimeout(() => {
            if (this.state.activity === 'thinking') this.set({ activity: 'listening' })
          }, 1200)
        }
        break
      }
      case 'error':
        console.warn('[realtime]', ev.error)
        if (/expired|session.*(limit|maximum)/i.test(String(ev.error?.message || ev.error?.code))) void this.reconnect()
        break
    }
  }

  // ---------------------------------------------------------------- audio

  private setupMeters() {
    if (!this.ctx || this.micAnalyser) return
    try {
      const micSrc = this.ctx.createMediaStreamSource(this.mic!)
      this.micAnalyser = this.ctx.createAnalyser()
      this.micAnalyser.fftSize = 512
      micSrc.connect(this.micAnalyser)
      this.mixDest = this.ctx.createMediaStreamDestination()
      micSrc.connect(this.mixDest)
      const buf = new Uint8Array(256)
      const out = new Uint8Array(256)
      const loop = () => {
        const rms = (a: AnalyserNode | null, b: Uint8Array) => {
          if (!a) return 0
          a.getByteTimeDomainData(b as any)
          let s = 0
          for (const v of b) s += ((v - 128) / 128) ** 2
          return Math.min(1, Math.sqrt(s / b.length) * 4)
        }
        this.level = this.paused ? 0 : rms(this.micAnalyser, buf)
        this.outLevel = rms(this.outAnalyser, out)
        this.raf = requestAnimationFrame(loop)
      }
      this.raf = requestAnimationFrame(loop)
    } catch (e) {
      console.warn('meters unavailable', e)
    }
  }

  private attachRemote(stream: MediaStream) {
    if (!this.ctx) return
    try {
      this.remoteSource?.disconnect()
      this.remoteSource = this.ctx.createMediaStreamSource(stream)
      this.outAnalyser = this.outAnalyser || this.ctx.createAnalyser()
      this.outAnalyser.fftSize = 512
      this.remoteSource.connect(this.outAnalyser)
      if (this.mixDest) this.remoteSource.connect(this.mixDest)
    } catch (e) {
      console.warn('could not mix remote audio', e)
    }
  }

  private startRecorder() {
    const mime = pickMime()
    const stream = this.mixDest?.stream || this.mic
    if (!mime || !stream) return
    try {
      const rec = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 48_000 })
      this.recMime = rec.mimeType || mime
      // Each recorder owns its segment number and counter, so a late final
      // chunk from a recorder torn down by a reconnect can't collide.
      const seg = this.segment++
      let seq = 0
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this.queueUpload(e.data, seg, seq++)
      }
      rec.start(CHUNK_MS)
      this.recorder = rec
    } catch (e) {
      console.warn('recording unavailable', e)
    }
  }

  private queueUpload(blob: Blob, seg: number, seq: number) {
    const sid = this.sessionId
    this.uploads = this.uploads.then(async () => {
      const url = `/api/talk/audio?link=${encodeURIComponent(this.link)}&sessionId=${sid}&seg=${seg}&seq=${seq}`
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          const r = await fetch(url, { method: 'POST', body: blob, headers: { 'content-type': 'application/octet-stream' } })
          if (r.ok || r.status === 400 || r.status === 404 || r.status === 413) return
          if (r.status === 409) await this.saveNow()
        } catch {}
        await sleep(1000 * 2 ** attempt)
      }
    })
  }

  private stopRecorder(): Promise<void> {
    const rec = this.recorder
    this.recorder = null
    if (!rec || rec.state === 'inactive') return Promise.resolve()
    return new Promise((resolve) => {
      rec.addEventListener('stop', () => resolve(), { once: true })
      try {
        rec.stop()
      } catch {
        resolve()
      }
      setTimeout(resolve, 3000)
    })
  }

  // ---------------------------------------------------------------- saving

  private payload() {
    return {
      link: this.link,
      sessionId: this.sessionId,
      version: Date.now(),
      turns: this.state.turns,
      durationSec: this.elapsed(),
      audioMime: this.recMime || undefined,
    }
  }

  private scheduleSave() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.saveNow()
    }, 1500)
  }

  async saveNow() {
    if (!this.sessionId) return
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const r = await fetch('/api/talk/save', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(this.payload()),
          keepalive: true,
        })
        if (r.ok) {
          this.set({ savedAt: Date.now() })
          return
        }
        if (r.status === 404) return
      } catch {}
      await sleep(800 * 2 ** attempt)
    }
  }

  // ---------------------------------------------------------------- controls

  pause() {
    if (this.state.phase !== 'live' || this.paused) return
    this.paused = true
    this.accumulatedSec = this.elapsed()
    this.lastConnectedAt = 0
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = false))
    this.send({ type: 'response.cancel' })
    this.send({ type: 'output_audio_buffer.clear' })
    this.audioEl.muted = true
    try {
      this.recorder?.pause()
    } catch {}
    this.set({ activity: 'paused' })
    void this.saveNow()
  }

  resume() {
    if (!this.paused) return
    this.paused = false
    this.lastConnectedAt = Date.now()
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = true))
    this.audioEl.muted = false
    try {
      this.recorder?.resume()
    } catch {}
    this.set({ activity: 'thinking' })
    this.send({
      type: 'response.create',
      response: { instructions: 'The storyteller paused for a moment and is back. Welcome them back in a few words and gently pick up where you left off.' },
    })
  }

  async finish() {
    if (this.ending) return
    this.ending = true
    this.set({ phase: 'finishing' })
    this.accumulatedSec = this.elapsed()
    this.lastConnectedAt = 0
    if ((globalThis as any).__TALK_DEBUG) console.info('[dbg]', 'finish start')
    await this.stopRecorder()
    if ((globalThis as any).__TALK_DEBUG) console.info('[dbg]', 'recorder stopped')
    this.teardownConnection()
    // Let pending audio pieces finish uploading (bounded so the button never hangs).
    await Promise.race([this.uploads, sleep(12_000)])
    if ((globalThis as any).__TALK_DEBUG) console.info('[dbg]', 'uploads done')
    let done = false
    for (let attempt = 0; attempt < 4 && !done; attempt++) {
      try {
        const r = await fetch('/api/talk/end', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...this.payload(), reason: 'done' }),
        })
        done = r.ok || r.status === 404
      } catch {}
      if (!done) await sleep(1000 * 2 ** attempt)
    }
    if ((globalThis as any).__TALK_DEBUG) console.info('[dbg]', 'end posted', done)
    this.cleanupAll()
    this.set({ phase: 'done', activity: 'listening', savedAt: Date.now() })
  }

  private teardownConnection() {
    this.intentionalClose = true
    try {
      this.recorder?.stop()
    } catch {}
    this.recorder = null
    try {
      this.dc?.close()
    } catch {}
    try {
      this.pc?.close()
    } catch {}
    this.dc = null
    this.pc = null
  }

  private cleanupAll() {
    if (this.tick) clearInterval(this.tick)
    this.tick = null
    cancelAnimationFrame(this.raf)
    this.mic?.getTracks().forEach((t) => t.stop())
    this.mic = null
    this.micAnalyser = null
    this.outAnalyser = null
    this.mixDest = null
    this.remoteSource = null
    try {
      void this.ctx?.close()
    } catch {}
    this.ctx = null
    try {
      this.wakeLock?.release?.()
    } catch {}
    this.wakeLock = null
    document.removeEventListener('visibilitychange', this.onVisibility)
    window.removeEventListener('pagehide', this.onPageHide)
    this.audioEl.srcObject = null
  }

  /** Back to the start screen for another conversation. */
  reset() {
    this.sessionId = null
    this.paused = false
    this.reconnects = 0
    this.accumulatedSec = 0
    this.set({ phase: 'idle', activity: 'connecting', turns: [], hearing: '', elapsedSec: 0, error: null })
  }

  private async acquireWakeLock() {
    try {
      this.wakeLock = await (navigator as any).wakeLock?.request('screen')
    } catch {}
  }

  private onVisibility = () => {
    if (document.visibilityState === 'visible' && this.state.phase === 'live') {
      void this.acquireWakeLock()
      if (this.ctx?.state === 'suspended') void this.ctx.resume()
    }
  }

  private onPageHide = () => {
    if (!this.sessionId || this.state.phase !== 'live') return
    try {
      const blob = new Blob([JSON.stringify({ ...this.payload(), reason: 'pagehide' })], { type: 'text/plain' })
      navigator.sendBeacon('/api/talk/end', blob)
    } catch {}
  }
}
