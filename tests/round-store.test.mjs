import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'
import { deleteRoundAndUpdateLatest, writeFileAtomically } from '../app/round-store.mjs'
import { contentSha256 } from '../app/round-archive.mjs'

async function setupRound(root, id, exportedAt, transcript, engineOk = true) {
  const path = resolve(root, 'rounds', id)
  await mkdir(path, { recursive: true })
  await writeFile(resolve(path, 'prompt-package.json'), JSON.stringify({ meta: { package_id: id }, transcript: { full_text: transcript } }))
  await writeFile(resolve(path, 'round.json'), JSON.stringify({ package_id: id, exported_at: exportedAt, engine: { ok: engineOk } }))
}

test('deleting a non-latest round leaves latest unchanged', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'canvas-round-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const latest = resolve(root, 'latest-prompt-package.json')
  await setupRound(root, 'round_a', '2026-01-01T00:00:00.000Z', 'A-only')
  await setupRound(root, 'round_b', '2026-01-02T00:00:00.000Z', 'B-only')
  await writeFile(latest, await readFile(resolve(root, 'rounds/round_b/prompt-package.json')))
  await deleteRoundAndUpdateLatest({ roundsDir: resolve(root, 'rounds'), latestPackagePath: latest, packageId: 'round_a' })
  assert.equal(JSON.parse(await readFile(latest, 'utf8')).meta.package_id, 'round_b')
})

test('deleting latest rewinds it and deleting the only round removes it', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'canvas-round-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const latest = resolve(root, 'latest-prompt-package.json')
  await setupRound(root, 'round_a', '2026-01-01T00:00:00.000Z', 'unique-A')
  await setupRound(root, 'round_b', '2026-01-02T00:00:00.000Z', 'unique-B')
  await writeFile(latest, await readFile(resolve(root, 'rounds/round_b/prompt-package.json')))
  await deleteRoundAndUpdateLatest({ roundsDir: resolve(root, 'rounds'), latestPackagePath: latest, packageId: 'round_b' })
  assert.equal(JSON.parse(await readFile(latest, 'utf8')).meta.package_id, 'round_a')
  await deleteRoundAndUpdateLatest({ roundsDir: resolve(root, 'rounds'), latestPackagePath: latest, packageId: 'round_a' })
  await assert.rejects(readFile(latest, 'utf8'), { code: 'ENOENT' })
})

test('latest fallback skips newer rounds whose engine compile failed', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'canvas-round-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const latest = resolve(root, 'latest-prompt-package.json')
  await setupRound(root, 'round_success', '2026-01-01T00:00:00.000Z', 'successful', true)
  await setupRound(root, 'round_failed', '2026-01-02T00:00:00.000Z', 'failed', false)
  await setupRound(root, 'round_latest', '2026-01-03T00:00:00.000Z', 'latest', true)
  await writeFile(latest, await readFile(resolve(root, 'rounds/round_latest/prompt-package.json')))
  await deleteRoundAndUpdateLatest({ roundsDir: resolve(root, 'rounds'), latestPackagePath: latest, packageId: 'round_latest' })
  assert.equal(JSON.parse(await readFile(latest, 'utf8')).meta.package_id, 'round_success')
})

test('repeated delete cannot erase the original tombstone and reopen a stale ID', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'canvas-round-repeat-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await setupRound(root, 'repeat', '2026-01-01T00:00:00Z', 'ok')
  const args = { roundsDir: resolve(root, 'rounds'), latestPackagePath: resolve(root, 'latest-prompt-package.json'), packageId: 'repeat' }
  const tombstone = resolve(root, 'deleted-rounds/repeat.json')
  await deleteRoundAndUpdateLatest(args)
  const before = await readFile(tombstone, 'utf8')
  await deleteRoundAndUpdateLatest(args)
  assert.equal(await readFile(tombstone, 'utf8'), before)
})

test('rewinding latest skips damaged, wrong-identity and tombstoned archives', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'canvas-rewind-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const latest = resolve(root, 'latest-prompt-package.json')
  const rounds = resolve(root, 'rounds')
  const ids = ['safe', 'wrong_id', 'missing_id', 'broken', 'wrong_hash', 'deleted', 'latest']
  for (const [i, id] of ids.entries()) {
    await setupRound(root, id, new Date(i * 1000).toISOString(), id)
  }
  await writeFile(resolve(rounds, 'wrong_id/prompt-package.json'), '{"meta":{"package_id":"foreign"}}')
  await writeFile(resolve(rounds, 'missing_id/prompt-package.json'), '{}')
  await writeFile(resolve(rounds, 'broken/prompt-package.json'), '{')
  const manifest = resolve(rounds, 'wrong_hash/round.json')
  await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest)), content_sha256: '0'.repeat(64) }))
  await mkdir(resolve(root, 'deleted-rounds'))
  await writeFile(resolve(root, 'deleted-rounds/deleted.json'), '{')
  await writeFile(latest, await readFile(resolve(rounds, 'latest/prompt-package.json')))
  await deleteRoundAndUpdateLatest({ roundsDir: rounds, latestPackagePath: latest, packageId: 'latest' })
  assert.deepEqual(await readFile(latest), await readFile(resolve(rounds, 'safe/prompt-package.json')))
})

test('concurrent atomic writes use collision-proof temporary paths', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'canvas-round-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = resolve(root, 'latest-prompt-package.json')
  await Promise.all([
    writeFileAtomically(target, 'first'),
    writeFileAtomically(target, 'second'),
    writeFileAtomically(target, 'third'),
  ])
  assert.ok(['first', 'second', 'third'].includes(await readFile(target, 'utf8')))
  assert.deepEqual((await readdir(root)).filter((name) => name.endsWith('.tmp')), [])
})

for (const damage of ['invalid_json', 'hash_mismatch', 'package_identity', 'manifest_identity', 'tombstone']) {
  test(`deleting latest skips a fallback with ${damage}`, async (t) => {
    const root = await mkdtemp(resolve(tmpdir(), 'canvas-round-store-integrity-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const latest = resolve(root, 'latest-prompt-package.json')
    await setupRound(root, 'round_a', '2026-01-01T00:00:00.000Z', 'valid legacy round')
    await setupRound(root, 'round_b', '2026-01-02T00:00:00.000Z', 'damaged newer round')
    await setupRound(root, 'round_c', '2026-01-03T00:00:00.000Z', 'latest')
    const rawPath = resolve(root, 'rounds/round_b/prompt-package.json')
    const manifestPath = resolve(root, 'rounds/round_b/round.json')
    if (damage === 'invalid_json') await writeFile(rawPath, '{broken')
    if (damage === 'hash_mismatch') {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      manifest.content_sha256 = contentSha256(await readFile(rawPath, 'utf8'))
      await writeFile(manifestPath, JSON.stringify(manifest))
      await writeFile(rawPath, JSON.stringify({ meta: { package_id: 'round_b' }, tampered: true }))
    }
    if (damage === 'package_identity') await writeFile(rawPath, JSON.stringify({ meta: { package_id: 'another_round' } }))
    if (damage === 'manifest_identity') {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      await writeFile(manifestPath, JSON.stringify({ ...manifest, package_id: 'another_round' }))
    }
    if (damage === 'tombstone') {
      await mkdir(resolve(root, 'deleted-rounds'))
      await writeFile(resolve(root, 'deleted-rounds/round_b.json'), '')
    }
    await writeFile(latest, await readFile(resolve(root, 'rounds/round_c/prompt-package.json')))
    await deleteRoundAndUpdateLatest({ roundsDir: resolve(root, 'rounds'), latestPackagePath: latest, packageId: 'round_c' })
    assert.deepEqual(await readFile(latest), await readFile(resolve(root, 'rounds/round_a/prompt-package.json')))
  })
}
