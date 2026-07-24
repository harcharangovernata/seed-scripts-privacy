import { existsSync } from 'node:fs'
import { scanArtifacts } from './lib/artifacts.js'
import { readSecretFile } from './lib/env.js'

const root = process.env.PRIVACY_DEMO_RESULTS_DIR
if (!root || !existsSync(root)) throw new Error('PRIVACY_DEMO_RESULTS_DIR does not exist')
const secrets: string[] = []
if (process.env.DEMO_PASSWORD_FILE) secrets.push(readSecretFile(process.env.DEMO_PASSWORD_FILE))
if (process.env.DEMO_ACCESS_TOKEN_FILE) secrets.push(readSecretFile(process.env.DEMO_ACCESS_TOKEN_FILE))
scanArtifacts(root, secrets)
