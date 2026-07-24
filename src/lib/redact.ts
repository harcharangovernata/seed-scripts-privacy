const jwtPattern = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g
const bearerPattern = /Bearer\s+[A-Za-z0-9._~-]+/gi
const sensitiveKeyPattern = /("?(?:access_token|refresh_token|authorization|cookie|password|client_secret)"?\s*[:=]\s*)"?[^",\s}]+"?/gi
const minimumLiteralSecretLength = 8

function scannableLiteralSecrets(secrets: string[]): string[] {
  // Short values cannot be distinguished reliably from ordinary report text.
  // Structured password/token fields remain covered by the patterns above.
  return secrets.filter((secret) => secret.length >= minimumLiteralSecretLength)
}

export function redactText(input: string, secrets: string[] = []): string {
  let output = input.replace(jwtPattern, '[REDACTED_JWT]').replace(bearerPattern, 'Bearer [REDACTED]')
  output = output.replace(sensitiveKeyPattern, '$1[REDACTED]')
  for (const secret of scannableLiteralSecrets(secrets)) output = output.split(secret).join('[REDACTED_SECRET]')
  return output
}

export function containsSecretMaterial(input: string, secrets: string[] = []): string[] {
  const hits: string[] = []
  if (jwtPattern.test(input)) hits.push('JWT-like token')
  jwtPattern.lastIndex = 0
  if (bearerPattern.test(input)) hits.push('Bearer authorization header')
  bearerPattern.lastIndex = 0
  if (/"(?:access_token|refresh_token|cookies|origins)"\s*:/i.test(input)) hits.push('storage-state key')
  for (const secret of scannableLiteralSecrets(secrets)) if (input.includes(secret)) hits.push('supplied secret literal')
  return [...new Set(hits)]
}
