import { readFileSync, statSync } from 'node:fs'
import type { RuntimeConfig } from './types.js'

interface ResetContract {
  schemaVersion: number
  tenantId: string
  owner: string
  procedure: string
  requiredRole: string
  expectedMinutes: number
  rehearsedAt: string
  evidenceUri: string
  postResetChecks: string[]
}

interface WriterReservation {
  schemaVersion: number
  reservationId: string
  tenantId: string
  owner: string
  targetHost: string
  issuedAt: string
  expiresAt: string
}

function jsonFile(path: string, label: string): Record<string, unknown> {
  const mode = statSync(path).mode & 0o777
  if ((mode & 0o022) !== 0) throw new Error(`${label} must not be writable by group or others: ${path}`)
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${label} must contain a JSON object`)
  return parsed as Record<string, unknown>
}

function nonempty(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be a non-empty string`)
  return value.trim()
}

function timestamp(value: unknown, field: string): Date {
  const parsed = new Date(nonempty(value, field))
  if (!Number.isFinite(parsed.getTime())) throw new Error(`${field} must be an ISO timestamp`)
  return parsed
}

export function validateApplyContracts(config: RuntimeConfig, tenantId: string): { reset: ResetContract; reservation: WriterReservation } {
  if (!config.resetContractPath) throw new Error('DEMO_RESET_CONTRACT is required for apply')
  if (!config.writerReservationPath) throw new Error('DEMO_WRITER_RESERVATION is required for apply')

  const rawReset = jsonFile(config.resetContractPath, 'reset contract')
  const reset: ResetContract = {
    schemaVersion: Number(rawReset.schemaVersion),
    tenantId: nonempty(rawReset.tenantId, 'reset.tenantId'),
    owner: nonempty(rawReset.owner, 'reset.owner'),
    procedure: nonempty(rawReset.procedure, 'reset.procedure'),
    requiredRole: nonempty(rawReset.requiredRole, 'reset.requiredRole'),
    expectedMinutes: Number(rawReset.expectedMinutes),
    rehearsedAt: timestamp(rawReset.rehearsedAt, 'reset.rehearsedAt').toISOString(),
    evidenceUri: nonempty(rawReset.evidenceUri, 'reset.evidenceUri'),
    postResetChecks: Array.isArray(rawReset.postResetChecks) ? rawReset.postResetChecks.map((item) => nonempty(item, 'reset.postResetChecks[]')) : [],
  }
  if (reset.schemaVersion !== 1) throw new Error('reset.schemaVersion must be 1')
  if (reset.tenantId !== tenantId) throw new Error('Reset contract tenant does not match the authenticated tenant')
  if (!Number.isFinite(reset.expectedMinutes) || reset.expectedMinutes <= 0) throw new Error('reset.expectedMinutes must be positive')
  if (!reset.postResetChecks.length) throw new Error('reset.postResetChecks must name at least one validation')
  const rehearsalAgeMs = Date.now() - new Date(reset.rehearsedAt).getTime()
  if (rehearsalAgeMs < 0 || rehearsalAgeMs > 90 * 24 * 60 * 60 * 1000) throw new Error('Reset rehearsal evidence must be no more than 90 days old')

  const rawReservation = jsonFile(config.writerReservationPath, 'writer reservation')
  const reservation: WriterReservation = {
    schemaVersion: Number(rawReservation.schemaVersion),
    reservationId: nonempty(rawReservation.reservationId, 'reservation.reservationId'),
    tenantId: nonempty(rawReservation.tenantId, 'reservation.tenantId'),
    owner: nonempty(rawReservation.owner, 'reservation.owner'),
    targetHost: nonempty(rawReservation.targetHost, 'reservation.targetHost').toLowerCase(),
    issuedAt: timestamp(rawReservation.issuedAt, 'reservation.issuedAt').toISOString(),
    expiresAt: timestamp(rawReservation.expiresAt, 'reservation.expiresAt').toISOString(),
  }
  if (reservation.schemaVersion !== 1) throw new Error('reservation.schemaVersion must be 1')
  if (reservation.tenantId !== tenantId) throw new Error('Writer reservation tenant does not match the authenticated tenant')
  if (reservation.targetHost !== config.webUrl.hostname.toLowerCase()) throw new Error('Writer reservation host does not match DEMO_WEB_URL')
  if (new Date(reservation.issuedAt).getTime() > Date.now() + 60_000) throw new Error('Writer reservation was issued in the future')
  if (new Date(reservation.expiresAt).getTime() <= Date.now()) throw new Error('Writer reservation is expired')
  return { reset, reservation }
}
