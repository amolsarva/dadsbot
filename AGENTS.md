<!-- ai-readme-pointer -->
> **AI: read `~/Documents/root/AI-README.md` first, then this folder's `AI-README.md`. Before finishing, append your learnings to the *Learnings* section of that AI-README.**

# AGENTS

- Read `README.md` first: architecture, storage layout, env, tests.
- `npm run check` (types + unit tests + build) must pass before any push. For anything touching the talk page, `lib/talk-client.ts`, `lib/interviewer.ts` or `lib/process.ts`, also run `scripts/e2e-voice.mjs` (real voice conversation) and say so.
- Never delete conversation data. Sessions are hidden, not deleted. v1 data in the old Supabase tables/bucket is kept untouched.
- Secrets: `.env.local` is a symlink to `root/utils and keys/vault/dadsbot/env.local`. Never commit or print values.
- Build/node_modules outside iCloud: the v2 worktree lives at `~/Library/Caches/dadsbot-v2` (branch `v2`).
