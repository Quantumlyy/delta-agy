import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { isAbsolutePath, isWithin, pathKey, relativePath, safeFileName, samePath } from '../lib/paths.mjs'
import {
  loadCheckoutPolicy,
  readProjectPolicy,
  recordsAutomatically,
  saveCheckoutPolicy,
  serializeProjectPolicy,
} from '../lib/project-policy.mjs'

test('pathKey preserves POSIX case sensitivity and normalizes Windows canonical prefixes', () => {
  assert.equal(pathKey('/Users/Ada/Project/'), '/Users/Ada/Project')
  assert.notEqual(pathKey('/Users/Ada/Project'), pathKey('/Users/ada/project'))

  assert.equal(pathKey('\\\\?\\C:\\Users\\Ada\\Repo\\'), 'C:/Users/Ada/Repo')
  assert.equal(pathKey('c:\\Users\\Ada\\Repo'), 'C:/Users/Ada/Repo')
  assert.equal(pathKey('\\\\?\\UNC\\server\\share\\repo\\'), '//server/share/repo')

  assert.equal(samePath('\\\\?\\C:\\Users\\Ada\\Repo', 'c:/Users/Ada/Repo/'), true)
  assert.equal(isWithin('C:\\Users\\Ada\\Repo\\src\\a.ts', '\\\\?\\c:\\Users\\Ada\\Repo'), true)
  assert.equal(isAbsolutePath('/tmp/a'), true)
  assert.equal(isAbsolutePath('C:\\repo'), true)
  assert.equal(isAbsolutePath('\\\\server\\share\\repo'), true)
  assert.equal(isAbsolutePath('relative/path'), false)
})

test('safeFileName is invertible and collision-free', () => {
  assert.equal(safeFileName('abc_123-XYZ'), 'abc_123-XYZ')
  assert.notEqual(safeFileName('a/b'), safeFileName('a_b'))
  assert.equal(safeFileName('a/b'), 'a%002fb')
})

test('relativePath computes POSIX relative paths inside root and undefined outside', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delta-agy-paths-'))
  try {
    const file = path.join(dir, 'src', 'index.mjs')
    assert.equal(relativePath(file, dir), 'src/index.mjs')
    assert.equal(relativePath(dir, dir), undefined)
    assert.equal(relativePath('/etc/hosts', dir), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('project-policy parses, validates, preserves unknown keys, and updates git info/exclude', async () => {
  assert.deepEqual(readProjectPolicy(undefined).policy, { mode: 'manual', configured: false })

  const badJson = readProjectPolicy('{not-json')
  assert.equal(badJson.malformed, true)
  assert.match(badJson.policy.problem, /not valid JSON/)

  const missingOrg = readProjectPolicy(JSON.stringify({ threads: { mode: 'private' } }))
  assert.equal(missingOrg.policy.configured, false)
  assert.match(missingOrg.policy.problem, /non-empty organization/)

  const serialized = serializeProjectPolicy(
    { customKey: 42, threads: { extra: true, mode: 'manual' } },
    'organization',
    'org_123',
  )
  const reparsed = readProjectPolicy(serialized)
  assert.equal(reparsed.policy.mode, 'organization')
  assert.equal(reparsed.policy.organization, 'org_123')
  assert.equal(recordsAutomatically(reparsed.policy), true)
  assert.equal(reparsed.document.customKey, 42)
  assert.equal(reparsed.document.threads.extra, true)

  const repo = await mkdtemp(path.join(os.tmpdir(), 'delta-agy-policy-repo-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const saved = await saveCheckoutPolicy(repo, 'private', 'org_abc')
    assert.equal(saved.excluded, true)
    const loaded = await loadCheckoutPolicy(repo)
    assert.equal(loaded.policy.mode, 'private')
    assert.equal(loaded.policy.organization, 'org_abc')

    // Saving twice should not duplicate the info/exclude entry.
    await saveCheckoutPolicy(repo, 'manual', 'org_abc')
    const excludeText = await readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8')
    const matches = excludeText.split('\n').filter((line) => line.trim() === '/.delta/settings.json')
    assert.equal(matches.length, 1)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})
