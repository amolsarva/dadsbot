const API = 'https://api.openai.com/v1'

export const REALTIME_MODEL = () => process.env.REALTIME_MODEL || 'gpt-realtime-2.1'
export const TRANSCRIBE_MODEL = () => process.env.TRANSCRIBE_MODEL || 'gpt-4o-transcribe'
export const SUMMARY_MODEL = () => process.env.SUMMARY_MODEL || 'gpt-5.4-mini'

function key() {
  const k = process.env.OPENAI_API_KEY
  if (!k) throw new Error('OPENAI_API_KEY is not set')
  return k
}

export const END_TOOL = {
  type: 'function',
  name: 'end_conversation',
  description:
    'Call this only after the storyteller has said they want to stop for today and you have already said a warm goodbye out loud.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
} as const

/**
 * Mints a short-lived client secret for one WebRTC realtime call. The browser
 * never sees the real API key; the secret expires in a few minutes if unused.
 */
export async function mintRealtimeSecret(opts: { instructions: string; voice: string; transcriptionPrompt: string; language?: string }) {
  const lang = /^[a-z]{2}$/i.test(opts.language || '') ? opts.language!.toLowerCase() : undefined
  const body = {
    expires_after: { anchor: 'created_at', seconds: 600 },
    session: {
      type: 'realtime',
      model: REALTIME_MODEL(),
      instructions: opts.instructions,
      tools: [END_TOOL],
      audio: {
        input: {
          transcription: {
            model: TRANSCRIBE_MODEL(),
            ...(opts.transcriptionPrompt ? { prompt: opts.transcriptionPrompt.slice(0, 900) } : {}),
            ...(lang ? { language: lang } : {}),
          },
          // Older storytellers pause mid-thought. "low" eagerness waits longer
          // before deciding they've finished, so the bot doesn't cut them off.
          turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: true, interrupt_response: true },
          noise_reduction: { type: 'far_field' },
        },
        output: { voice: opts.voice, speed: 0.95 },
      },
    },
  }
  const res = await fetch(`${API}/realtime/client_secrets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key()}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  const json = (await res.json().catch(() => ({}))) as any
  if (!res.ok || !json?.value) {
    throw new Error(`realtime secret: ${res.status} ${JSON.stringify(json?.error || json).slice(0, 300)}`)
  }
  return { secret: json.value as string, expiresAt: json.expires_at as number, model: REALTIME_MODEL() }
}

/** One structured-output call. Returns parsed JSON matching `schema`. */
export async function structured<T>(opts: { system: string; user: string; schemaName: string; schema: object; timeoutMs?: number }): Promise<T> {
  const res = await fetch(`${API}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key()}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: SUMMARY_MODEL(),
      reasoning_effort: 'low',
      messages: [
        { role: 'system', content: opts.system },
        { role: 'user', content: opts.user },
      ],
      response_format: { type: 'json_schema', json_schema: { name: opts.schemaName, strict: true, schema: opts.schema } },
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
  })
  const json = (await res.json().catch(() => ({}))) as any
  if (!res.ok) throw new Error(`summary model: ${res.status} ${JSON.stringify(json?.error || json).slice(0, 300)}`)
  const content = json?.choices?.[0]?.message?.content
  if (typeof content !== 'string') throw new Error('summary model returned no content')
  return JSON.parse(content) as T
}
