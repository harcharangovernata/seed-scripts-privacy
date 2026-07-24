import { resolve } from 'node:path'
import { authenticate } from './lib/auth.js'
import { writeResultJson } from './lib/artifacts.js'
import { loadRuntimeConfig } from './lib/env.js'
import { loadManifest } from './lib/manifest.js'
import { buildPlan } from './lib/planner.js'
import { applyPlan } from './lib/reconciler.js'
import type { RuntimeConfig } from './lib/types.js'

interface Arguments {
  command: RuntimeConfig['command']
  out?: string
  plan?: string
  confirmHost?: string
  confirmTenant?: string
  confirmDemoTenant?: string
  expectNoChanges: boolean
}

function parseArguments(argv: string[]): Arguments {
  const command = argv.shift()
  if (!['plan', 'apply'].includes(command ?? '')) throw new Error('Usage: privacy-demo <plan|apply> [options]')
  const result: Arguments = { command: command as Arguments['command'], expectNoChanges: false }
  while (argv.length) {
    const flag = argv.shift()
    if (flag === '--expect-no-changes') {
      result.expectNoChanges = true
      continue
    }
    const value = argv.shift()
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`)
    if (flag === '--out') result.out = resolve(value)
    else if (flag === '--plan') result.plan = resolve(value)
    else if (flag === '--confirm-host') result.confirmHost = value
    else if (flag === '--confirm-tenant') result.confirmTenant = value
    else if (flag === '--confirm-demo-tenant') result.confirmDemoTenant = value
    else throw new Error(`Unknown option: ${flag}`)
  }
  return result
}

function assertApplyConfirmations(args: Arguments, config: RuntimeConfig, tenantId: string): void {
  if (!args.plan) throw new Error('apply requires --plan')
  if (args.confirmHost !== config.webUrl.hostname) throw new Error('--confirm-host must exactly equal DEMO_WEB_URL hostname')
  if (args.confirmTenant !== tenantId) throw new Error('--confirm-tenant must exactly equal the authenticated tenant')
  if (args.confirmDemoTenant !== tenantId) throw new Error('--confirm-demo-tenant must exactly equal the authenticated tenant')
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2))
  const config = loadRuntimeConfig(args.command)
  const manifest = loadManifest(config.manifestPath)
  const auth = await authenticate(config)
  if (args.command === 'plan') {
    const plan = await buildPlan(config, manifest, auth)
    const output = args.out ?? resolve(config.resultsDir, 'plan.json')
    writeResultJson(output, plan)
    process.stdout.write(`${output}\n`)
    return
  }
  assertApplyConfirmations(args, config, auth.tenantId)
  const report = await applyPlan(config, manifest, auth, { planPath: args.plan as string, expectNoChanges: args.expectNoChanges })
  process.stdout.write(`${JSON.stringify(report.actions)}\n`)
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`privacy-demo: ${message}\n`)
  process.exitCode = 1
})
