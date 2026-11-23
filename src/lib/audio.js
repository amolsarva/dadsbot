function createBandpass(ctx) {
  const hp = ctx.createBiquadFilter()
  hp.type = 'highpass'
  hp.frequency.value = 250
  const lp = ctx.createBiquadFilter()
  lp.type = 'lowpass'
  lp.frequency.value = 3600
  hp.connect(lp)
  return { input: hp, output: lp }
}

function rms(buf) {
  let sum = 0
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
  return Math.sqrt(sum / buf.length)
}

export async function calibrateRMS(seconds = 2.0) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  const ctx = new AudioContext()
  const src = ctx.createMediaStreamSource(stream)
  const { input, output } = createBandpass(ctx)
  src.connect(input)
  const an = ctx.createAnalyser()
  an.fftSize = 2048
  output.connect(an)
  const data = new Float32Array(an.fftSize)
  const samples = []
  const end = performance.now() + seconds * 1000
  while (performance.now() < end) {
    an.getFloatTimeDomainData(data)
    samples.push(rms(data))
    await new Promise((r) => setTimeout(r, 50))
  }
  stream.getTracks().forEach((t) => t.stop())
  await ctx.close()

  if (!samples.length) return 0.01

  samples.sort((a, b) => a - b)
  const keepCount = Math.max(1, Math.floor(samples.length * 0.7))
  const trimmed = samples.slice(0, keepCount)
  const median = trimmed[Math.floor(trimmed.length / 2)] ?? 0.01
  const mean =
    trimmed.reduce((sum, value) => (Number.isFinite(value) ? sum + value : sum), 0) /
    trimmed.length
  const candidate = Number.isFinite(median) ? median : Number.isFinite(mean) ? mean : 0.01
  const MIN_BASELINE = 0.0001
  const MAX_BASELINE = 0.05
  const baseline = Math.min(Math.max(candidate, MIN_BASELINE), MAX_BASELINE)
  return baseline
}

export async function recordUntilSilence(options) {
  const {
    baseline,
    minDurationMs = 1200,
    maxDurationMs = 180000,
    silenceMs = 1600,
    graceMs = 600,
    shouldForceStop = () => false,
    startRatio = 3.0,
    stopRatio = 2.0,
    quietStreak: quietStreakThreshold = 8,
    onAudioLevel = null,
  } = options

  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  const ctx = new AudioContext()
  const src = ctx.createMediaStreamSource(stream)
  const { input, output } = createBandpass(ctx)
  src.connect(input)
  const an = ctx.createAnalyser()
  an.fftSize = 2048
  output.connect(an)
  const proc = ctx.createScriptProcessor(2048, 1, 1)
  output.connect(proc)
  proc.connect(ctx.destination)
  // Safari/iOS supports neither webm nor ogg, so the old webm-only choice threw
  // NotSupportedError from the MediaRecorder constructor and recording failed
  // outright on iPhone. Negotiate against what the browser actually reports and
  // fall back to its own default rather than forcing a container on it.
  const MIME_CANDIDATES = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
  ]
  const supportedMime =
    typeof MediaRecorder.isTypeSupported === 'function'
      ? MIME_CANDIDATES.find((candidate) => MediaRecorder.isTypeSupported(candidate))
      : undefined
  const rec = supportedMime
    ? new MediaRecorder(stream, { mimeType: supportedMime })
    : new MediaRecorder(stream)
  // Whatever the browser actually chose is what the bytes are; report that.
  const mime = (rec.mimeType && rec.mimeType.length ? rec.mimeType : supportedMime) || 'audio/webm'
  const chunks = []
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data)
  }
  // Record from the moment we start listening, not from the moment speech is
  // detected. Detection needs several loud frames in a row, so starting the
  // recorder then clipped the first word or two of every answer — and soft
  // openings ("Well, my father…") the most.
  rec.start()
  let started = false
  let startedAt = 0
  let lastLoud = performance.now()
  let quietStreak = 0
  let loudStreak = 0
  const data = new Float32Array(an.fftSize)
  let stopReason = 'unknown'

  return await new Promise((resolve) => {
    let done = false
    const finish = (result) => {
      if (done) return
      done = true
      cleanup()
      resolve(result)
    }

    rec.onstop = () => {
      if (done) return
      const blob = new Blob(chunks, { type: mime })
      const durationMs = started ? Math.max(0, performance.now() - startedAt) : 0
      finish({ blob, durationMs, started, stopReason, mimeType: mime })
    }

    proc.onaudioprocess = () => {
      if (done) return
      an.getFloatTimeDomainData(data)
      const safeBaseline = baseline > 0.0001 ? baseline : 0.0001
      const level = rms(data) / safeBaseline
      if (onAudioLevel) onAudioLevel(level)
      const now = performance.now()
      if (!started) {
        if (shouldForceStop()) {
          stopReason = 'force_stop_before_start'
          try {
            if (rec.state === 'recording') rec.stop()
          } catch {}
          finish({ blob: new Blob([], { type: mime }), durationMs: 0, started: false, stopReason, mimeType: mime })
          return
        }
        if (level >= startRatio) {
          if (++loudStreak >= 3) {
            started = true
            startedAt = now
            lastLoud = now
            stopReason = 'pending'
          }
        } else {
          loudStreak = 0
        }
      } else {
        if (level < stopRatio) quietStreak++
        else {
          quietStreak = 0
          lastLoud = now
        }
        const elapsed = now - startedAt
        const silenceElapsed = now - lastLoud
        if (elapsed >= maxDurationMs) {
          stopReason = 'max_duration'
          rec.stop()
        } else if (shouldForceStop()) {
          stopReason = 'force_stop_after_start'
          if (rec.state === 'recording') rec.stop()
          else finish({ blob: new Blob(chunks, { type: mime }), durationMs: elapsed, started, stopReason, mimeType: mime })
        } else if (elapsed >= minDurationMs && quietStreak >= quietStreakThreshold && silenceElapsed >= silenceMs + graceMs) {
          stopReason = 'silence'
          rec.stop()
        }
      }
    }
    function cleanup() {
      try {
        if (rec.state === 'recording') rec.stop()
      } catch {}
      try {
        proc.disconnect()
        output.disconnect()
      } catch {}
      try {
        stream.getTracks().forEach((t) => t.stop())
      } catch {}
      try {
        ctx.close()
      } catch {}
    }
  })
}

export async function blobToBase64(blob) {
  return new Promise((res) => {
    const reader = new FileReader()
    reader.onload = () => res(String(reader.result).split(',')[1])
    reader.readAsDataURL(blob)
  })
}
