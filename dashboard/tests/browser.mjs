import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

import { toolNames } from '../../src/application/usage/calls.ts'
import { example } from '../src/sample/queue.ts'

const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge', headless: true })

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })

  page.setDefaultTimeout(8000)
  const errors = []

  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/Failed to load resource/.test(msg.text())) console.error(msg.text().slice(0, 250))
  })
  page.on('pageerror', (error) => {
    console.error(error.message)
    errors.push(error.message)
  })
  const feed = example(new Date('2026-12-16T11:00:00Z'))

  let code = 401,
    data = feed

  await page.route('https://dashboard.example/**', async (route) => {
    const path = new URL(route.request().url()).pathname

    if (path === '/api/ops/queue') return route.fulfill({ status: code, json: code === 200 ? data : {} })
    if (path === '/dashboard/') return route.fulfill({ path: 'public/dashboard/index.html' })
    if (/^\/(assets|_build)\/[\w./-]+$/.test(path)) return route.fulfill({ path: `public${path}` })
    return route.abort()
  })
  const open = () => page.goto('https://dashboard.example/dashboard/')
  const button = (name) => page.getByRole('button', { name, exact: true })

  const snap = async (name) => {
    await page.evaluate(() => document.fonts.ready)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    if (process.env.SCREEB_SCREENSHOTS) await page.screenshot({ path: `.local/dashboard-${name}.png` })
  }

  await open()
  await button('Explore sample data').waitFor()
  await snap('login')
  await button('Explore sample data').click()
  await page.getByText('Daily runs', { exact: true }).waitFor()
  const search = () => new URL(page.url()).search

  assert.equal(search(), '?sample=1')
  await page.mouse.move(8, 8)
  await snap('desktop')
  await button('30 days').click()
  const table = (title) => page.locator('article.table').filter({ hasText: title }).locator('tbody tr')

  assert.equal(await table('Daily reports').count(), 30)
  assert.equal(await table('Where time goes').count(), 7)
  assert.match(await table('Where time goes').first().innerText(), /Socket changes/)
  await page.getByLabel('Timing metric').selectOption('saveConfirmationSeconds')
  await page.setViewportSize({ width: 375, height: 812 })
  await snap('mobile')
  await button('7 days').click()
  assert.equal(await table('Daily reports').count(), 7)
  await button('Usage').click()
  await page.getByText('Recent players', { exact: true }).waitFor()
  // The address holds the view, so it survives a reload and Back returns to the previous report.
  assert.equal(search(), '?view=usage&days=7&sample=1')
  await page.reload()
  await page.getByText('Recent players', { exact: true }).waitFor()
  await page.goBack()
  await page.getByText('Daily reports', { exact: true }).waitFor()
  assert.equal(await table('Daily reports').count(), 7)
  await page.goForward()
  await page.getByText('Recent players', { exact: true }).waitFor()
  await snap('usage-mobile')
  await page.setViewportSize({ width: 1440, height: 1100 })
  await button('14 days').click()
  await snap('usage')
  assert.equal(await page.locator('.tool-list tbody tr').count(), toolNames.length)
  await page.getByLabel('Find a tool').fill('gear')
  assert.equal(await page.locator('.tool-list tbody tr').count(), 2)
  await page.getByLabel('Find a tool').fill('gear move')
  assert.equal(await page.locator('.tool-list tbody tr').count(), 1)
  await page.getByLabel('Sort tools').selectOption('errors')
  await button('Queue').click()
  await button('Exit sample').click()
  await button('Explore sample data').waitFor()
  assert.equal(search(), '')
  code = 403
  await open()
  await page.getByText('Switch Bungie account').waitFor()
  code = 200
  data = { ...feed, days: feed.days.map((d) => ({ ...d, metrics: null })) }
  await open()
  await page.getByText('No reports for these dates').waitFor()
  data = feed
  await button('Refresh reports').click()
  await page.getByText('Run outcomes', { exact: true }).waitFor()
  const download = page.waitForEvent('download')

  await button('Export CSV').click()
  assert.equal((await download).suggestedFilename(), 'screeb-queue-2026-12-16.csv')
  code = 401
  await button('Refresh reports').click()
  await button('Explore sample data').waitFor()
  assert.equal(await page.locator('tbody').count(), 0)
  assert.deepEqual(errors, [])
  console.log('Dashboard browser checks passed.')
} finally {
  await browser.close()
}
