import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'

// Commit repair and delete rewind must agree on which round can be read.
export class RoundSubmissionError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]))
  }
  return value
}

export function contentSha256(serializedPackage) {
  return hashValue(JSON.parse(serializedPackage))
}

function hashValue(parsed) {
  return createHash('sha256').update(JSON.stringify(canonicalValue(parsed))).digest('hex')
}

// Early archives may omit the manifest ID or digest. If present they
// must agree, and the package always has to identify its own directory.
export function manifestMatches(manifest, packageId) {
  return manifest?.package_id === undefined || manifest.package_id === packageId
}

export function archiveMatches(manifest, record, packageId) {
  return manifestMatches(manifest, packageId) && record?.value?.meta?.package_id === packageId &&
    (manifest.content_sha256 === undefined || manifest.content_sha256 === record.contentSha)
}

export async function readJson(path) {
  let raw
  try { raw = await readFile(path, 'utf8') } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid manifest')
    return value
  } catch {
    throw new RoundSubmissionError('ROUND_INCOMPLETE', '本轮档案状态损坏，不能覆盖归档。')
  }
}

export async function isTombstoned(roundPath, packageId) {
  const tombstonePath = resolve(roundPath, '..', '..', 'deleted-rounds', `${packageId}.json`)
  try { await readFile(tombstonePath); return true } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

export async function readOptional(path) {
  try { return await readFile(path, 'utf8') } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

export async function readPackage(path) {
  const raw = await readOptional(path)
  if (raw === null) return null
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid package')
    return { raw, value, contentSha: hashValue(value) }
  } catch {
    throw new RoundSubmissionError('ROUND_INCOMPLETE', '本轮原始 Prompt Package 损坏，不能覆盖归档。')
  }
}

export async function newestSuccessfulRound(roundsDir, excludeId = null) {
  const entries = await readdir(roundsDir, { withFileTypes: true }).catch((error) => {
    if (error?.code === 'ENOENT') return []
    throw error
  })
  const candidates = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === excludeId) continue
    try {
      const roundPath = resolve(roundsDir, entry.name)
      const manifest = await readJson(resolve(roundPath, 'round.json'))
      if (manifest?.engine?.ok !== true) continue
      candidates.push({
        packageId: entry.name,
        exportedAt: String(manifest.exported_at ?? ''),
        roundPath,
        manifest,
      })
    } catch (error) {
      // A damaged candidate must never become latest, but it must not prevent
      // a different valid successful round from being selected.
      if (error?.code === 'ROUND_INCOMPLETE') continue
      throw error
    }
  }
  candidates.sort((left, right) => {
    const byTime = right.exportedAt.localeCompare(left.exportedAt)
    return byTime || right.packageId.localeCompare(left.packageId)
  })
  // Only read the newest viable raw package. Reading every historical raw
  // package on every save makes archive cost grow with the user's lifetime data.
  for (const candidate of candidates) {
    try {
      if (await isTombstoned(candidate.roundPath, candidate.packageId)) continue
      const record = await readPackage(resolve(candidate.roundPath, 'prompt-package.json'))
      if (!archiveMatches(candidate.manifest, record, candidate.packageId)) continue
      return { ...candidate, packageContents: record.raw }
    } catch (error) {
      if (error?.code === 'ROUND_INCOMPLETE') continue
      throw error
    }
  }
  return null
}
