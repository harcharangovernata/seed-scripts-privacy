import { chromium, type Browser } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { privacyScreenTitle } from '../../src/lib/privacy-screens.js'

describe('privacy screen titles', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true })
  })

  afterAll(async () => {
    await browser.close()
  })

  test('accepts both semantic headings and deployed CardTitle divs', async () => {
    const page = await browser.newPage()
    await page.setContent(`
      <h1>Privacy Inventory</h1>
      <div class="card-title">Privacy Overview</div>
    `)

    await expect(privacyScreenTitle(page, /^Privacy Inventory$/i).isVisible()).resolves.toBe(true)
    await expect(privacyScreenTitle(page, /^Privacy Overview$/i).isVisible()).resolves.toBe(true)
    await expect(privacyScreenTitle(page, /^Privacy Settings$/i).isVisible()).resolves.toBe(false)

    await page.close()
  })
})
