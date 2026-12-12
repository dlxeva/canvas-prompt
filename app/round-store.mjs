import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { isTombstoned, manifestMatches, newestSuccessfulRound, readJson, readOptional as tryRead, RoundSubmissionError } from './round-integrity.mjs'
import { basename, resolve } from 'node:path'
import { cancelRoundHandoff, clearRoundHandoffCancellation } from './round-lifecycle.mjs'

function temporaryPath(path) {
  return `${path}.${process.pid}.${randomUUID()}.tmp`
}

const roundLocks = new Map()
const latestLocks = new Map()

/** All callers pass the absolute round directory, never a bare package ID. */
export async function withRoundLock(roundPath, task) {
  const key = resolve(roundPath)
  const previous = roundLocks.get(key) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(task)
  roundLocks.set(key, current)
  try {
    return await current
  } finally {
    if (roundLocks.get(key) === current) roundLocks.delete(key)
  }
}

/** Check mutability inside the same lock used by commit and delete. */
export async function mutateRound(roundPath, task) {
  return withRoundLock(roundPath, async () => {
    const packageId = basename(resolve(roundPath))
    if (await isTombstoned(roundPath, packageId)) throw new RoundSubmissionError('ROUND_GONE', '本轮已删除。请开始新一轮后重新发送。')
    const manifest = await readJson(resolve(roundPath, 'round.json'))
    if (!manifestMatches(manifest, packageId)) throw new RoundSubmissionError('ROUND_INCOMPLETE', '本轮档案标识不一致，不能追加素材。')
    if (manifest?.engine?.ok === true) throw Object.assign(new Error('本轮已提交，不能再追加素材。'), { code: 'ROUND_COMMITTED' })
    return task()
  })
}

/** Serialize latest-pointer replacement across independent round submissions. */
export async function withLatestLock(latestPackagePath, task) {
  const previous = latestLocks.get(latestPackagePath) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(task)
  latestLocks.set(latestPackagePath, current)
  try {
    return await current
  } finally {
    if (latestLocks.get(latestPackagePath) === current) latestLocks.delete(latestPackagePath)
  }
}

export async function writeFileAtomically(path, contents) {
  const temporary = temporaryPath(path)
  await writeFile(temporary, contents, 'utf8')
  await rename(temporary, path)
}

/** Keep mutable latest consistent with immutable per-round storage on deletion. */
async function deleteRoundAndUpdateLatestLocked({ roundsDir, latestPackagePath, packageId }) {
  const roundPath = resolve(roundsDir, packageId)
  const tombstonesDir = resolve(roundsDir, '..', 'deleted-rounds')
  const tombstonePath = resolve(tombstonesDir, `${packageId}.json`)
  // A retry may arrive after a successful delete, or after a crash between
  // recording the tombstone and removing the directory. Preserve that guard.
  const alreadyDeleted = await isTombstoned(roundPath, packageId)
  let wroteTombstone = false
  // Register cancellation before touching the filesystem. Any completion,
  // timeout, or child-exit event already in flight becomes a no-op.
  cancelRoundHandoff(roundPath)

  const latestContents = await tryRead(latestPackagePath)
  let latestPackageId = null
  let latestChanged = false
  try {
    if (latestContents) {
      try { latestPackageId = JSON.parse(latestContents)?.meta?.package_id ?? null } catch { /* invalid latest is not promoted */ }
    }
    if (latestPackageId === packageId) {
      const replacement = await newestSuccessfulRound(roundsDir, packageId)
      if (replacement) await writeFileAtomically(latestPackagePath, replacement.packageContents)
      else await unlink(latestPackagePath).catch((error) => { if (error?.code !== 'ENOENT') throw error })
      latestChanged = true
    }
    // Preserve a small tombstone outside the immutable Round directory. A
    // deleted package ID must never be silently resurrected by a stale retry.
    if (!alreadyDeleted) {
      await mkdir(tombstonesDir, { recursive: true })
      await writeFileAtomically(tombstonePath, `${JSON.stringify({ package_id: packageId, deleted_at: new Date().toISOString() }, null, 2)}\n`)
      wroteTombstone = true
    }
    await rm(roundPath, { recursive: true, force: alreadyDeleted })
  } catch (error) {
    // The round still exists when deletion fails, so allow its active handoff
    // to keep reporting status after restoring the mutable latest pointer.
    if (!alreadyDeleted) {
      if (latestChanged && latestContents) await writeFileAtomically(latestPackagePath, latestContents)
      if (wroteTombstone) await unlink(tombstonePath).catch(() => undefined)
      clearRoundHandoffCancellation(roundPath)
    }
    throw error
  }
}

export async function deleteRoundAndUpdateLatest(options) {
  const roundPath = resolve(options.roundsDir, options.packageId)
  return withRoundLock(roundPath, () => withLatestLock(options.latestPackagePath, () => deleteRoundAndUpdateLatestLocked(options)))
}
