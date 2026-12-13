import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

const decompress = promisify(gunzip)

async function orderedSegments(directory: string, suffix: string, expected?: number) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const names = entries.filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => entry.name).sort()
  if ((expected !== undefined && names.length !== expected) ||
      names.some((name, index) => name !== String(index + 1).padStart(6, '0') + suffix)) {
    throw new Error('本轮分段不完整或数量不符，请重试。')
  }
  return names
}

export async function readSegmentedPackage(directory: string, limit: number, expected?: number) {
  const names = await orderedSegments(directory, '.part', expected)
  if (!names.length) throw new Error('未找到本轮上下文检查点。')
  // A UTF-8 character may straddle parts. Do not hold both the complete
  // binary payload and a concatenated copy while constructing the JSON.
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let total = 0
  for (const name of names) {
    const bytes = await readFile(resolve(directory, name))
    total += bytes.length
    if (total > limit) throw new Error('本轮上下文超过本地归档上限。')
    if (!bytes.length) throw new Error('上下文分段为空，请重试。')
    text += decoder.decode(bytes, { stream: true })
  }
  return JSON.parse(text + decoder.decode())
}

export async function summarizeTraceSegments(directory: string, expected?: number) {
  const segments = await orderedSegments(directory, '.json.gz', expected)
  if (!segments.length) return null
  const hash = createHash('sha256')
  let eventCount = 0
  let uncompressedBytes = 0
  let compressedBytes = 0
  // Fold each NDJSON block in order. A long session must not decompress
  // every checkpoint into memory at the same time.
  for (const name of segments) {
    const block = await readFile(resolve(directory, name))
    const chunk = await decompress(block)
    compressedBytes += block.length
    uncompressedBytes += chunk.length
    hash.update(chunk)
    let start = 0
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      if (end > start) eventCount++
      start = end + 1
    }
    if (start < chunk.length) eventCount++
  }
  return {
    segments,
    event_count: eventCount,
    uncompressed_bytes: uncompressedBytes,
    compressed_bytes: compressedBytes,
    content_sha256: hash.digest('hex'),
  }
}
