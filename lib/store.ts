import { promises as fs } from 'node:fs'
import path from 'node:path'

/**
 * One tiny key/value blob store. Everything Dadsbot keeps (people, sessions,
 * life stories, audio) is a file under a key like `people/abc.json`.
 *
 * Two drivers:
 *  - supabase: Supabase Storage bucket (production, Vercel)
 *  - local:    a folder on disk (`.data/` by default) for running on your own machine
 *
 * The driver is chosen by STORAGE=supabase|local; it defaults to supabase when
 * SUPABASE_URL is set, otherwise local.
 */
export interface BlobStore {
  readonly kind: 'supabase' | 'local'
  get(key: string): Promise<Buffer | null>
  put(key: string, body: Buffer | string, contentType: string): Promise<void>
  list(prefix: string): Promise<string[]>
  remove(keys: string[]): Promise<void>
  /** A URL the browser can fetch directly (signed, expiring), or null to proxy through the app. */
  signedUrl(key: string, seconds: number): Promise<string | null>
}

const ROOT_PREFIX = 'v2/'

class LocalStore implements BlobStore {
  readonly kind = 'local' as const
  constructor(private dir: string) {}
  private file(key: string) {
    const safe = path.normalize(key).replace(/^(\.\.(\/|\\|$))+/, '')
    return path.join(this.dir, safe)
  }
  async get(key: string) {
    try {
      return await fs.readFile(this.file(key))
    } catch (e: any) {
      if (e?.code === 'ENOENT') return null
      throw e
    }
  }
  async put(key: string, body: Buffer | string) {
    const f = this.file(key)
    await fs.mkdir(path.dirname(f), { recursive: true })
    const tmp = `${f}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(tmp, body)
    await fs.rename(tmp, f)
  }
  async list(prefix: string) {
    const dir = this.file(prefix)
    try {
      const names = await fs.readdir(dir)
      return names.filter((n) => !n.endsWith('.tmp')).map((n) => prefix.replace(/\/?$/, '/') + n)
    } catch (e: any) {
      if (e?.code === 'ENOENT') return []
      throw e
    }
  }
  async remove(keys: string[]) {
    await Promise.all(keys.map((k) => fs.rm(this.file(k), { force: true })))
  }
  async signedUrl() {
    return null
  }
}

class SupabaseStore implements BlobStore {
  readonly kind = 'supabase' as const
  constructor(
    private url: string,
    private key: string,
    private bucket: string,
  ) {}
  private headers(extra: Record<string, string> = {}) {
    return { apikey: this.key, Authorization: `Bearer ${this.key}`, ...extra }
  }
  private objectPath(key: string) {
    return `${encodeURIComponent(this.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`
  }
  private async call(input: string, init: RequestInit, attempt = 0): Promise<Response> {
    try {
      const res = await fetch(`${this.url}/storage/v1/${input}`, { ...init, cache: 'no-store' })
      if (res.status >= 500 && attempt < 2) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
        return this.call(input, init, attempt + 1)
      }
      return res
    } catch (e) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
        return this.call(input, init, attempt + 1)
      }
      throw e
    }
  }
  async get(key: string) {
    const res = await this.call(`object/authenticated/${this.objectPath(key)}`, { headers: this.headers() })
    if (res.status === 404 || res.status === 400) {
      // Supabase answers 400 "Object not found" for missing keys.
      const text = await res.text()
      if (res.status === 404 || /not.?found/i.test(text)) return null
      throw new Error(`storage get ${key}: ${res.status} ${text.slice(0, 200)}`)
    }
    if (!res.ok) throw new Error(`storage get ${key}: ${res.status} ${(await res.text()).slice(0, 200)}`)
    return Buffer.from(await res.arrayBuffer())
  }
  async put(key: string, body: Buffer | string, contentType: string) {
    const res = await this.call(`object/${this.objectPath(key)}`, {
      method: 'POST',
      headers: this.headers({ 'content-type': contentType, 'x-upsert': 'true', 'cache-control': 'no-cache' }),
      body: typeof body === 'string' ? body : new Uint8Array(body),
    })
    if (!res.ok) throw new Error(`storage put ${key}: ${res.status} ${(await res.text()).slice(0, 200)}`)
  }
  async list(prefix: string) {
    const dir = prefix.replace(/\/$/, '')
    const out: string[] = []
    for (let offset = 0; ; offset += 1000) {
      const res = await this.call(`object/list/${encodeURIComponent(this.bucket)}`, {
        method: 'POST',
        headers: this.headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ prefix: dir + '/', limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }),
      })
      if (!res.ok) throw new Error(`storage list ${prefix}: ${res.status} ${(await res.text()).slice(0, 200)}`)
      const rows = (await res.json()) as Array<{ name: string }>
      out.push(...rows.filter((r) => r.name && r.name !== '.emptyFolderPlaceholder').map((r) => `${dir}/${r.name}`))
      if (rows.length < 1000) break
    }
    return out
  }
  async remove(keys: string[]) {
    if (!keys.length) return
    const res = await this.call(`object/${encodeURIComponent(this.bucket)}`, {
      method: 'DELETE',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ prefixes: keys }),
    })
    if (!res.ok) throw new Error(`storage remove: ${res.status} ${(await res.text()).slice(0, 200)}`)
  }
  async signedUrl(key: string, seconds: number) {
    const res = await this.call(`object/sign/${this.objectPath(key)}`, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ expiresIn: seconds }),
    })
    if (!res.ok) return null
    const { signedURL } = (await res.json()) as { signedURL?: string }
    return signedURL ? `${this.url}/storage/v1${signedURL}` : null
  }
  async ensureBucket() {
    const res = await this.call(`bucket/${encodeURIComponent(this.bucket)}`, { headers: this.headers() })
    if (res.ok) return
    const created = await this.call('bucket', {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ id: this.bucket, name: this.bucket, public: false }),
    })
    if (!created.ok && created.status !== 409) {
      throw new Error(`could not create bucket ${this.bucket}: ${created.status} ${(await created.text()).slice(0, 200)}`)
    }
  }
}

/** Prefixes every key so v2 data never collides with the old app's objects. */
class Prefixed implements BlobStore {
  constructor(private inner: BlobStore) {}
  get kind() {
    return this.inner.kind
  }
  get(k: string) {
    return this.inner.get(ROOT_PREFIX + k)
  }
  put(k: string, b: Buffer | string, t: string) {
    return this.inner.put(ROOT_PREFIX + k, b, t)
  }
  async list(p: string) {
    return (await this.inner.list(ROOT_PREFIX + p)).map((k) => k.slice(ROOT_PREFIX.length))
  }
  remove(ks: string[]) {
    return this.inner.remove(ks.map((k) => ROOT_PREFIX + k))
  }
  signedUrl(k: string, s: number) {
    return this.inner.signedUrl(ROOT_PREFIX + k, s)
  }
}

let cached: { store: BlobStore; ready: Promise<void> } | null = null

export function storageConfig() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '')
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  const bucket = process.env.STORAGE_BUCKET || 'dadsbot-stories'
  const mode = (process.env.STORAGE || (url && key ? 'supabase' : 'local')).toLowerCase()
  return { mode, url, key, bucket, dir: process.env.LOCAL_DATA_DIR || path.join(process.cwd(), '.data') }
}

export async function store(): Promise<BlobStore> {
  if (!cached) {
    const cfg = storageConfig()
    if (cfg.mode === 'supabase') {
      if (!cfg.url || !cfg.key) throw new Error('STORAGE=supabase needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY')
      const s = new SupabaseStore(cfg.url, cfg.key, cfg.bucket)
      cached = { store: new Prefixed(s), ready: s.ensureBucket() }
    } else {
      cached = { store: new Prefixed(new LocalStore(cfg.dir)), ready: Promise.resolve() }
    }
    cached.ready.catch(() => {
      cached = null
    })
  }
  const c = cached
  await c.ready
  return c.store
}

export async function getJson<T>(key: string): Promise<T | null> {
  const buf = await (await store()).get(key)
  if (!buf) return null
  return JSON.parse(buf.toString('utf8')) as T
}

export async function putJson(key: string, value: unknown) {
  await (await store()).put(key, JSON.stringify(value, null, 2), 'application/json')
}

export async function getText(key: string) {
  const buf = await (await store()).get(key)
  return buf ? buf.toString('utf8') : null
}

export async function putText(key: string, value: string) {
  await (await store()).put(key, value, 'text/markdown; charset=utf-8')
}
