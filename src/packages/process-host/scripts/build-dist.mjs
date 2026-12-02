import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { runProcess } from '@orca/process-host'
import lockfile from 'proper-lockfile'
import {
  DIST_LOCK_PATH,
  DIST_LOCK_STALE_MS,
  stagingDirectory,
  syncCompiledOutput
} from '../../../../config/scripts/workspace-package-build/dist-publication.mjs'

const COMPILE_TIMEOUT_MS = 120_000

function resolvePackageCompiler(packageDir) {
  const manifestPath = createRequire(join(packageDir, 'package.json')).resolve(
    'typescript/package.json'
  )
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.tsc
  if (!bin) {
    throw new Error(`${manifestPath} does not declare a tsc binary`)
  }
  return join(dirname(manifestPath), bin)
}

async function compileAndSync(packageDir, assertLockHeld) {
  const stagingDir = stagingDirectory(packageDir)
  try {
    const compile = await runProcess({
      program: process.execPath,
      args: [resolvePackageCompiler(packageDir), '-p', 'tsconfig.json', '--outDir', stagingDir],
      cwd: packageDir,
      timeoutMs: COMPILE_TIMEOUT_MS
    })
    if (compile.code !== 0) {
      const detail = [compile.stdout, compile.stderr].filter(Boolean).join('\n').trim()
      const reason = compile.timedOut ? 'timed out' : (compile.signal ?? compile.code)
      throw new Error(`process-host compilation failed (${reason})${detail ? `:\n${detail}` : ''}`)
    }
    return await syncCompiledOutput(stagingDir, join(packageDir, 'dist'), assertLockHeld)
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

export async function buildPackageDist(packageDir) {
  const lockfilePath = join(packageDir, DIST_LOCK_PATH)
  let compromised
  // Held across compile and sync so an older source snapshot cannot publish after a newer one.
  const release = await lockfile.lock(packageDir, {
    lockfilePath,
    realpath: false,
    stale: DIST_LOCK_STALE_MS,
    retries: { retries: 1_000, minTimeout: 50, maxTimeout: 250 },
    onCompromised: (error) => {
      compromised = error
    }
  })
  const assertLockHeld = () => {
    if (compromised) {
      throw new Error(
        `process-host build lock was compromised; stopped publishing dist: ${compromised.message}`
      )
    }
  }
  try {
    const result = await compileAndSync(packageDir, assertLockHeld)
    assertLockHeld()
    return result
  } finally {
    // proper-lockfile already untracks compromised locks; releasing one could affect its new owner.
    if (!compromised) {
      await release()
    }
  }
}

// realpath: the entry path may reach this file through a symlinked directory.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    const packageDir = resolve(process.argv[2] ?? dirname(import.meta.dirname))
    const result = await buildPackageDist(packageDir)
    if (result.written > 0 || result.removed > 0) {
      console.log(
        `process-host dist: ${result.written} written, ${result.removed} removed, ${result.unchanged} unchanged`
      )
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
