import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { test as setup } from '@playwright/test'
import { loginViaPage } from '../../src/lib/auth.js'
import { loadRuntimeConfig } from '../../src/lib/env.js'

setup.setTimeout(180_000)

setup('authenticate through the deployed login UI', async ({ page }) => {
  const config = loadRuntimeConfig('verify')
  mkdirSync(dirname(config.authStatePath), { recursive: true, mode: 0o700 })
  chmodSync(dirname(config.authStatePath), 0o700)
  await loginViaPage(page, config)
  await page.context().storageState({ path: config.authStatePath })
  chmodSync(config.authStatePath, 0o600)
})
