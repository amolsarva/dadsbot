// Screenshots every page at phone and laptop width into test-results/.
import { chromium } from 'playwright'
const APP = process.env.APP || 'http://localhost:3123'
const b = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
for (const [w, h, tag] of [[390, 844, 'phone'], [1280, 900, 'desk']]) {
  for (const scheme of tag === 'phone' ? ['light', 'dark'] : ['light']) {
    const ctx = await b.newContext({ viewport: { width: w, height: h }, colorScheme: scheme, deviceScaleFactor: 1 })
    const p = await ctx.newPage()
    const shot = (n) => p.screenshot({ path: `test-results/${tag}-${scheme}-${n}.png`, fullPage: true })
    await p.goto(APP); await shot('1-signin')
    await p.fill('#passcode', process.env.FAMILY_PASSCODE); await p.click('button[type=submit]'); await p.waitForURL('**/family')
    await shot('2-family')
    const person = await p.locator('a.person-card').last().getAttribute('href')
    await p.goto(APP + person); await shot('3-person')
    await p.goto(APP + person + '?tab=story'); await shot('4-story')
    await p.goto(APP + person + '?tab=topics'); await shot('5-topics')
    await p.goto(APP + person + '?tab=settings'); await shot('6-settings')
    const sess = await (await p.goto(APP + person), p.locator('a.session-row').first().getAttribute('href'))
    await p.goto(APP + sess); await shot('7-session')
    await p.goto(APP + person + '?tab=settings')
    const link = (await p.locator('code').first().textContent()).trim()
    await p.goto(link); await p.waitForTimeout(300); await shot('8-talk')
    await ctx.close()
  }
}
await b.close()
