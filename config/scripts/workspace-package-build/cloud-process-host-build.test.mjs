import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { acquireDirectoryLock } from './cross-process-directory-lock.mjs'

const repoRoot = path.resolve(import.meta.dirname, '../../..')
const dist = path.join(repoRoot, 'src/packages/process-host/dist')
const buildScript = path.join(repoRoot, 'cloud/dev/scripts/build-process-host.mjs')

function runNode(args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' })
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0)
}

function distSnapshot() {
  return readdirSync(dist, { encoding: 'utf8', recursive: true })
    .sort()
    .map((file) => `${file}:${statSync(path.join(dist, file)).mtimeMs}`)
}

// Other gates read and publish this dist under the root builder's lock; Cloud's relay pretest must
// go through that builder, never a bare tsc that rewrites every file outside the lock.
it("Cloud's process-host build leaves a current dist to the root builder", () => {
  runNode(
    [path.join(repoRoot, 'config/scripts/workspace-package-build/build-workspace-packages.mjs')],
    repoRoot
  )
  const before = distSnapshot()
  runNode([buildScript], path.join(repoRoot, 'cloud'))
  expect(distSnapshot()).toEqual(before)
})

// A stand-in compiler that logs its span, so overlapping builds show as interleaved log lines.
const FAKE_COMPILER = `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
const outDir = process.argv[process.argv.indexOf('--outDir') + 1]
appendFileSync(process.env.BUILD_LOG, 'start ' + process.env.BUILDER + '\\n')
await new Promise((resolve) => setTimeout(resolve, 300))
mkdirSync(outDir, { recursive: true })
writeFileSync(outDir + '/run-process.js', 'built by ' + process.env.BUILDER + '\\n')
appendFileSync(process.env.BUILD_LOG, 'end ' + process.env.BUILDER + '\\n')
`

describe('process-host dist writers without the full root toolchain', () => {
  let scratch
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  function fakeCheckout() {
    scratch = mkdtempSync(path.join(tmpdir(), 'cloud-process-host-build-'))
    const packageDir = path.join(scratch, 'src/packages/process-host')
    mkdirSync(path.join(scratch, 'cloud'), { recursive: true })
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(path.join(packageDir, 'package.json'), '{}')
    writeFileSync(path.join(scratch, 'fake-tsc.mjs'), FAKE_COMPILER)
    return packageDir
  }

  function installPackage(packageDir, name) {
    const directory = path.join(packageDir, 'node_modules', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
    writeFileSync(path.join(directory, 'index.js'), '')
  }

  function startBuild(builder) {
    const driver = `
      import { buildProcessHost } from ${JSON.stringify(buildScript)}
      process.exitCode = await buildProcessHost({
        cloudDir: process.env.CLOUD_DIR,
        compilerArgs: () => [process.env.FAKE_TSC]
      })
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', driver], {
      env: {
        ...process.env,
        BUILDER: builder,
        BUILD_LOG: path.join(scratch, 'build.log'),
        CLOUD_DIR: path.join(scratch, 'cloud'),
        FAKE_TSC: path.join(scratch, 'fake-tsc.mjs')
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    return new Promise((resolve) => child.on('close', (code) => resolve({ code, output })))
  }

  function buildLog() {
    const log = path.join(scratch, 'build.log')
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
  }

  it('serializes concurrent Cloud-only builds of the same dist', async () => {
    const packageDir = fakeCheckout()
    const results = await Promise.all([startBuild('a'), startBuild('b')])
    for (const { code, output } of results) {
      expect(code, output).toBe(0)
    }
    const log = buildLog()
    expect(log).toHaveLength(4)
    // Each build's span ends before the other's begins.
    expect(log[0].split(' ')[1]).toBe(log[1].split(' ')[1])
    expect(log.map((line) => line.split(' ')[0])).toEqual(['start', 'end', 'start', 'end'])
    expect(readFileSync(path.join(packageDir, 'dist/run-process.js'), 'utf8')).toBe(
      `built by ${log[3].split(' ')[1]}\n`
    )
    expect(readdirSync(packageDir).sort()).toEqual(['dist', 'package.json'])
  })

  it.each([
    ['proper-lockfile is missing', ['tsx', 'typescript'], true],
    ['the root builder script is missing', ['proper-lockfile', 'tsx', 'typescript'], false]
  ])(
    'waits for the dist lock when %s instead of writing uncoordinated',
    async (_, packages, rootBuilder) => {
      const packageDir = fakeCheckout()
      for (const name of packages) {
        installPackage(packageDir, name)
      }
      mkdirSync(path.join(packageDir, 'scripts'))
      writeFileSync(path.join(packageDir, 'scripts/build-dist.mjs'), '')
      if (rootBuilder) {
        const builder = path.join(
          scratch,
          'config/scripts/workspace-package-build/build-workspace-packages.mjs'
        )
        mkdirSync(path.dirname(builder), { recursive: true })
        // An uncoordinated writer: reaching it means partial state skipped the lock.
        writeFileSync(
          builder,
          `import { mkdirSync, writeFileSync } from 'node:fs'
           mkdirSync(${JSON.stringify(path.join(packageDir, 'dist'))}, { recursive: true })
           writeFileSync(${JSON.stringify(path.join(packageDir, 'dist/run-process.js'))}, 'raw')`
        )
      }
      // Held the way the root builder holds it while publishing.
      const held = await acquireDirectoryLock(path.join(packageDir, '.dist-build.lock'))
      const build = startBuild('partial')
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(buildLog()).toEqual([])
      expect(existsSync(path.join(packageDir, 'dist'))).toBe(false)
      held.release()
      const { code, output } = await build
      expect(code, output).toBe(0)
      expect(buildLog()).toEqual(['start partial', 'end partial'])
      expect(readFileSync(path.join(packageDir, 'dist/run-process.js'), 'utf8')).toBe(
        'built by partial\n'
      )
    },
    15_000
  )
})
