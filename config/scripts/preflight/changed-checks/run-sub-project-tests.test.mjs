import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { reportProblems } from './run-sub-project-tests.mjs'

const runner = path.join(import.meta.dirname, 'run-sub-project-tests.mjs')

describe('whole-suite report verification', () => {
  const directory = path.join(tmpdir(), 'relay')
  const report = (...names) => ({
    testResults: names.map((name) => ({ name: path.join(directory, name) }))
  })
  const verify = (results) =>
    reportProblems(
      'cloud/apps/relay',
      directory,
      { files: ['src/a.test.ts'], wholeSuite: true },
      results
    )

  it('fails when a file selected alongside a changed wrapper is missing from the report', () => {
    expect(verify(report('src/b.test.ts'))).toEqual([
      "cloud/apps/relay's test config does not collect these selected tests:\nsrc/a.test.ts"
    ])
    expect(verify(report())).toEqual(['cloud/apps/relay tests ran no test file.'])
  })

  it('passes when the whole suite reported the selected file', () => {
    expect(verify(report('src/a.test.ts', 'src/b.test.ts'))).toEqual([])
  })
})

describe('sub-project build lock', () => {
  let scratch
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  function writePackage(dir, scripts) {
    mkdirSync(path.join(scratch, dir), { recursive: true })
    writeFileSync(path.join(scratch, dir, 'package.json'), JSON.stringify({ scripts }))
  }

  function holdBuild(packageDir, log) {
    const driver = `
      import { appendFileSync } from 'node:fs'
      import { withSubProjectBuildLock } from ${JSON.stringify(runner)}
      await withSubProjectBuildLock(process.env.ROOT, process.env.PACKAGE_DIR, async () => {
        appendFileSync(process.env.LOG, 'start ' + process.env.PACKAGE_DIR + '\\n')
        await new Promise((resolve) => setTimeout(resolve, 300))
        appendFileSync(process.env.LOG, 'end ' + process.env.PACKAGE_DIR + '\\n')
      })
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', driver], {
      env: { ...process.env, ROOT: scratch, PACKAGE_DIR: packageDir, LOG: log },
      stdio: ['ignore', 'ignore', 'pipe']
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += chunk))
    return new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr })))
  }

  // Both pretests rebuild a shared sibling package, so separate check:changed runs must take turns.
  it('serializes two independent processes building sub-projects of one install', async () => {
    scratch = mkdtempSync(path.join(tmpdir(), 'sub-project-build-lock-'))
    mkdirSync(path.join(scratch, 'cloud'))
    writeFileSync(path.join(scratch, 'cloud/pnpm-lock.yaml'), '')
    const shared = 'pnpm --filter @orca-cloud/postgres-schema build'
    writePackage('cloud/apps/relay', { pretest: shared, test: 'vitest run' })
    writePackage('cloud/apps/push', { pretest: shared, test: 'vitest run' })
    const log = path.join(scratch, 'build.log')
    const results = await Promise.all([
      holdBuild('cloud/apps/relay', log),
      holdBuild('cloud/apps/push', log)
    ])
    for (const { code, stderr } of results) {
      expect(code, stderr).toBe(0)
    }
    const events = readFileSync(log, 'utf8').trim().split('\n')
    expect(events.map((line) => line.split(' ')[0])).toEqual(['start', 'end', 'start', 'end'])
    expect(events[0].split(' ')[1]).toBe(events[1].split(' ')[1])
    expect(events[2].split(' ')[1]).toBe(events[3].split(' ')[1])
  })
})
