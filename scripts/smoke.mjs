import { chromium } from 'playwright'
import { strict as assert } from 'node:assert'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const url = process.env.RIGWEB_E2E_URL
if (!url || !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(url))
  throw new Error('Set RIGWEB_E2E_URL to an isolated local RIGcliWeb server')
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || 'chrome',
  headless: true,
})
const page = await browser.newPage({ viewport: { width: 1366, height: 810 } })
const name = 'web-' + Date.now().toString(36)
page.setDefaultTimeout(45000)
page.on('pageerror', (e) => console.error('browser error:', e.message))
page.on('console', (m) => {
  if (m.type() === 'error') console.error(m.text())
})
const btn = (name) => page.getByRole('button', { name, exact: true })
async function screen(label) {
  await page.screenshot({ path: join(tmpdir(), 'rigweb-' + label + '.png'), fullPage: true })
}
try {
  await page.goto(url)
  await btn('新建项目').waitFor()
  const d = await page.evaluate(async () => (await fetch('/api/dashboard')).json())
  if (!d.roots[0].startsWith('/tmp/rigcliweb-test-')) throw new Error('Use a dedicated test workspace')
  await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode())))
  await screen('overview')
  if (d.monitor.tasks.length) {
    await page.locator('button.task-row').first().click()
    await page.getByRole('dialog').waitFor()
    await page.getByText('加载中…').waitFor({ state: 'hidden' })
    assert.equal(await page.getByRole('alert').count(), 0)
    await btn('关闭').click()
  }
  await btn('新建项目').click()
  await page.getByLabel('项目名称').fill(name)
  const folder = d.roots[0] + '/' + name + ' with spaces'
  await page.getByLabel('WSL 工作目录').fill(folder)
  await screen('form')
  const submitted = page.waitForResponse(r => r.url().endsWith('/api/projects') && r.request().method() === 'POST')
  const before = performance.now()
  await btn('创建并启动').click()
  const response = await submitted
  const elapsed = performance.now() - before
  assert.equal(response.status(), 202)
  assert.ok((await response.json()).opId)
  console.log('create accepted in ms', Math.round(elapsed))
  await page.getByText('Rig 已启动', { exact: false }).waitFor({ timeout: 100000 })
  await page.getByText('main.lead', { exact: true }).waitFor()
  console.log('Launched', name, folder)
  await btn('新建 Mission').click()
  await page.getByPlaceholder('例如 release-v1').fill('release-v1')
  await btn('保存').click()
  await btn('新建 Slice').click()
  await page.getByPlaceholder('例如 release-v1').fill('read-back')
  await btn('保存').click()
  await page
    .getByText(/read-back/)
    .first()
    .waitFor()
  await screen('project')
  await page.reload()
  await page
    .getByText(/read-back/)
    .first()
    .waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await screen('mobile')
  assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true)
  console.log('Mission, slice, reload, mobile OK')
} catch (e) {
  await screen('error')
  console.log((await page.locator('body').innerText()).slice(0, 1200))
  throw e
} finally {
  await browser.close()
}
