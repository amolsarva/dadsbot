export function fmtDate(iso: string, opts: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) {
  return new Date(iso).toLocaleDateString('en-US', { timeZone: process.env.APP_TIMEZONE || 'America/New_York', ...opts })
}

export function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString('en-US', { timeZone: process.env.APP_TIMEZONE || 'America/New_York', hour: 'numeric', minute: '2-digit' })
}

export function fmtMinutes(sec: number) {
  if (sec < 60) return sec > 0 ? '< 1 min' : '—'
  const m = Math.round(sec / 60)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}

export function ago(iso: string) {
  const d = (Date.now() - Date.parse(iso)) / 1000
  if (d < 90) return 'just now'
  if (d < 3600) return `${Math.round(d / 60)} minutes ago`
  if (d < 86400) return `${Math.round(d / 3600)} hours ago`
  if (d < 86400 * 14) return `${Math.round(d / 86400)} days ago`
  return fmtDate(iso, { month: 'short', day: 'numeric', year: 'numeric' })
}
