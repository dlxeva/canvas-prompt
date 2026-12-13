import { mkdir, rm, stat } from 'node:fs/promises'
import { archiveMatches, contentSha256, isTombstoned, newestSuccessfulRound, readJson, readOptional, readPackage, RoundSubmissionError } from './round-integrity.mjs'
import { dirname, resolve } from 'node:path'
import { withLatestLock, writeFileAtomically } from './round-store.mjs'

export { contentSha256, RoundSubmissionError }

async function repairLatest({ roundPath, latestPackagePath }) {
  const roundsDir = dirname(roundPath)
  await withLatestLock(latestPackagePath, async () => {
    const newest = await newestSuccessfulRound(roundsDir)
    if (!newest) return
    const current = await readOptional(latestPackagePath)
    if (current === newest.packageContents) return
    await mkdir(dirname(latestPackagePath), { recursive: true })
    await writeFileAtomically(latestPackagePath, newest.packageContents)
  })
}

export async function updateRoundManifest(roundPath, patch) {
  const manifestPath = resolve(roundPath, 'round.json')
  const current = await readJson(manifestPath)
  if (!current) throw new RoundSubmissionError('ROUND_INCOMPLETE', '本轮归档不完整，不能更新交付状态。')
  const next = { ...current, ...patch }
  await writeFileAtomically(manifestPath, `${JSON.stringify(next, null, 2)}\n`)
  return next
}

/**
 * Commit an immutable round before its mutable latest pointer.
 *
 * The caller owns snapshot/raw-trace writes and compilation, but latest is
 * deliberately unreachable until both succeed. This small boundary is shared
 * by the Vite runtime and filesystem behaviour tests.
 */
/** @param {{
 * roundPath: string, latestPackagePath: string, serializedPackage: string,
 * packageId: string, durationMs?: number|null,
 * persistArtifacts: () => Promise<any>,
 * compileCore: (packagePath: string) => Promise<{ok: boolean, [key: string]: unknown}>,
 * now?: () => string,
 * }} options */
export async function archiveCompiledRound(options) {
  const {
    roundPath, latestPackagePath, serializedPackage, packageId,
    durationMs = null, persistArtifacts, compileCore,
    now = () => new Date().toISOString(),
  } = options
  const roundPackagePath = resolve(roundPath, 'prompt-package.json')
  const contentSha = contentSha256(serializedPackage)
  const tombstone = await isTombstoned(roundPath, packageId)
  if (tombstone) throw new RoundSubmissionError('ROUND_GONE', '本轮已删除。请开始新一轮后重新发送。')
  const existingManifest = await readJson(resolve(roundPath, 'round.json'))
  const existingPackage = await readPackage(roundPackagePath)
  if (existingManifest) {
    if (!existingPackage) throw new RoundSubmissionError('ROUND_INCOMPLETE', '本轮归档不完整，不能重复提交。')
    if (!archiveMatches(existingManifest, existingPackage, packageId)) {
      throw new RoundSubmissionError('ROUND_INCOMPLETE', '本轮原始 Prompt Package 与档案标识或摘要不一致，不能覆盖归档。')
    }
    if (existingPackage.contentSha !== contentSha) throw new RoundSubmissionError('ROUND_CONTENT_CONFLICT', '同一轮的内容已变化。请开始新一轮后重新发送。')
    const compileFailed = existingManifest.engine?.ok !== true
    if (!compileFailed) {
      await repairLatest({ roundPath, latestPackagePath })
      return { roundPackagePath, engine: existingManifest.engine, artifacts: null, manifest: existingManifest, reused: true }
    }
    // A failed compile is retryable. Preserve the package and independent
    // audio/source artifacts while rebuilding only the engine on retry.
    await rm(resolve(roundPath, 'engine'), { recursive: true, force: true })
    const artifacts = await persistArtifacts()
    const engine = await compileCore(roundPackagePath)
    const manifest = { package_id: packageId, content_sha256: contentSha, exported_at: existingManifest.exported_at ?? now(), duration_ms: durationMs, status: engine.ok ? 'engine_compiled' : 'engine_compile_failed', retryable: !engine.ok, engine }
    await writeFileAtomically(resolve(roundPath, 'round.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    if (engine.ok) await repairLatest({ roundPath, latestPackagePath })
    return { roundPackagePath, engine, artifacts, manifest, reused: false }
  }

  if (existingPackage) {
    if (existingPackage.contentSha !== contentSha) throw new RoundSubmissionError('ROUND_CONTENT_CONFLICT', '同一轮的内容已变化。请开始新一轮后重新发送。')
    // A process may have stopped after the raw package became durable but
    // before round.json. Recover the same bytes; never replace them with a
    // differently formatted or stale retry payload.
    const originalWriteTime = (await stat(roundPackagePath)).mtime.toISOString()
    const artifacts = await persistArtifacts()
    const engine = await compileCore(roundPackagePath)
    const manifest = { package_id: packageId, content_sha256: existingPackage.contentSha, exported_at: originalWriteTime, duration_ms: durationMs, status: engine.ok ? 'engine_compiled' : 'engine_compile_failed', retryable: !engine.ok, engine }
    await writeFileAtomically(resolve(roundPath, 'round.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    if (engine.ok) await repairLatest({ roundPath, latestPackagePath })
    return { roundPackagePath, engine, artifacts, manifest, reused: false, recovered: true }
  }

  await mkdir(roundPath, { recursive: true })
  await writeFileAtomically(roundPackagePath, serializedPackage)
  const artifacts = await persistArtifacts()
  const engine = await compileCore(roundPackagePath)
  const manifest = { package_id: packageId, content_sha256: contentSha, exported_at: now(), duration_ms: durationMs, status: engine.ok ? 'engine_compiled' : 'engine_compile_failed', retryable: !engine.ok, engine }
  await writeFileAtomically(resolve(roundPath, 'round.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  if (engine.ok) await repairLatest({ roundPath, latestPackagePath })
  return { roundPackagePath, engine, artifacts, manifest, reused: false }
}
