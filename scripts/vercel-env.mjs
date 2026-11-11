// Copies the six production env vars from the vault file into Vercel without printing them.
// Usage: node scripts/vercel-env.mjs [path-to-env-file]   (default: .env.local)
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const file = process.argv[2] || '.env.local'
const env = Object.fromEntries(
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => {
      const i = l.indexOf('=')
      return [l.slice(0, i), l.slice(i + 1).replace(/^["']|["']$/g, '')]
    }),
)
for (const k of ['OPENAI_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'STORAGE_BUCKET', 'FAMILY_PASSCODE', 'AUTH_SECRET']) {
  if (!env[k]) {
    console.log(`${k}: missing from ${file}`)
    continue
  }
  const r = spawnSync('vercel', ['env', 'add', k, 'production', '--force'], { input: env[k], encoding: 'utf8' })
  console.log(`${k}: ${r.status === 0 ? 'set' : 'FAILED ' + (r.stderr || '').trim().split('\n').pop()}`)
}
