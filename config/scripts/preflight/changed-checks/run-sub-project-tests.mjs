// check:changed step: run a sub-project's own `test` script on selected files (`--whole-suite`: the
// whole suite, still proving each selected file ran), then prove each ran.
// Why the script, not Vitest directly: cloud `pretest` hooks build the dist its tests import, and
// relay's wrapper gives each run its own scratch directories.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { withDirectoryLock } from '../../workspace-package-build/cross-process-directory-lock.mjs'
import { resolvePnpmCliInvocation } from '../../tool-invocation/pnpm-cli-invocation.mjs'

export const WHOLE_SUITE_FLAG = '--whole-suite'

export function installRootOf(root, packageDir) {
  for (let current = packageDir; current !== '.'; current = path.posix.dirname(current)) {
    if (existsSync(path.join(root, current, 'pnpm-lock.yaml'))) {
      return current
    }
  }
  return packageDir
}

// Only the sub-project's own install counts: resolving through the root's would hide a missing one.
export function hasOwnVitest(root, packageDir, installRoot) {
  for (let current = packageDir; ; current = path.posix.dirname(current)) {
    if (existsSync(path.join(root, current, 'node_modules', 'vitest', 'package.json'))) {
      return true
    }
    if (current === installRoot || current === '.') {
      return false
    }
  }
}

// Why: a test lifecycle that builds (a pre/post hook, or `pnpm build && vitest run` inline) rewrites
// outputs in place; cloud packages clean their dist first, and other sub-projects' tests read those
// outputs. An unreadable manifest counts.
export function buildsDuringTests(root, packageDir) {
  try {
    const { scripts = {} } = JSON.parse(
      readFileSync(path.join(root, packageDir, 'package.json'), 'utf8')
    )
    return Boolean(scripts.pretest || scripts.posttest || /\bbuild\b/.test(scripts.test ?? ''))
  } catch {
    return true
  }
}

// Per install root, not per package: pretests build sibling packages (relay's and push's both rebuild
// postgres-schema). check:changed runs these one at a time in-process; this spans its other runs.
export function subProjectBuildLockPath(root, packageDir) {
  return path.join(
    root,
    installRootOf(root, packageDir),
    'node_modules',
    '.cache',
    'orca-check-changed-build.lock'
  )
}

export function withSubProjectBuildLock(root, packageDir, task) {
  if (!buildsDuringTests(root, packageDir)) {
    return task()
  }
  return withDirectoryLock(subProjectBuildLockPath(root, packageDir), task, {
    onWait: (owner) =>
      console.log(
        `Waiting for another check:changed run's ${installRootOf(root, packageDir)} build${owner ? ` (pid ${owner.pid})` : ''}…`
      )
  })
}

function canonical(file) {
  try {
    return realpathSync(file)
  } catch {
    return path.resolve(file)
  }
}

/**
 * Selected files missing from Vitest's JSON report: the config filtered them out unrun.
 * Skip policy: a report entry proves Vitest collected the file, not that any test executed. A file
 * whose suites are all `.skip`/`.todo` passes here, as it does on the root runner and in CI; skips
 * are the author's explicit choice, and this guard catches only files the config never collects.
 */
export function findUnrunFiles(packageDirectory, files, report) {
  const ran = new Set((report.testResults ?? []).map((entry) => canonical(entry.name)))
  return files.filter((file) => !ran.has(canonical(path.join(packageDirectory, file))))
}

/** Why a run proves nothing: in whole-suite mode no file ran; in either mode a selected file is unrun. */
export function reportProblems(packageDir, packageDirectory, { files, wholeSuite }, report) {
  if (wholeSuite && (report.testResults ?? []).length === 0) {
    return [`${packageDir} tests ran no test file.`]
  }
  const unrun = findUnrunFiles(packageDirectory, files, report)
  return unrun.length > 0
    ? [[`${packageDir}'s test config does not collect these selected tests:`, ...unrun].join('\n')]
    : []
}

export function pnpmTestArgs(packageDir, files, maxWorkers, report) {
  return [
    // Explicit: the pretest hooks are the prerequisites this script exists to keep.
    '--config.enable-pre-post-scripts=true',
    '--dir',
    packageDir,
    'run',
    'test',
    ...files,
    maxWorkers,
    '--reporter=default',
    '--reporter=json',
    `--outputFile=${report}`
  ]
}

// Async so the build lock's refresh timer keeps running while the tests do.
function spawnAndWait(command, args, options) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, options)
    child.once('error', (error) => resolveRun({ status: null, error }))
    child.once('close', (code, signal) => resolveRun({ status: code ?? (signal ? 1 : 0) }))
  })
}

// Why not shell:true: Node joins arguments unquoted for cmd.exe, so a path with `&`, `^`, `%` or
// parentheses would be reinterpreted. process-host's quoting is the vetted cmd-shim path; this
// Windows branch is not exercised by any test or CI run.
async function spawnPnpm(pnpm, args, options) {
  if (!pnpm.shell) {
    return spawnAndWait(pnpm.command, [...pnpm.prefixArgs, ...args], options)
  }
  const { buildWindowsCmdShimCommandLine } = await import('@orca/process-host/windows-command-line')
  return spawnAndWait(
    process.env.ComSpec || 'cmd.exe',
    [buildWindowsCmdShimCommandLine(pnpm.command, [...pnpm.prefixArgs, ...args])],
    { ...options, windowsVerbatimArguments: true }
  )
}

async function main([packageDir, maxWorkers, ...rest]) {
  const wholeSuite = rest[0] === WHOLE_SUITE_FLAG
  const files = wholeSuite ? rest.slice(1) : rest
  const root = process.cwd()
  const installRoot = installRootOf(root, packageDir)
  if (!hasOwnVitest(root, packageDir, installRoot)) {
    console.error(
      [
        `${packageDir} dependencies are not installed, so these selected tests did not run:`,
        ...(wholeSuite ? ['(the whole suite)'] : []),
        ...files,
        `Install them with \`pnpm --dir ${installRoot} install --frozen-lockfile\` and rerun.`
      ].join('\n')
    )
    return 1
  }
  const scratch = mkdtempSync(path.join(tmpdir(), 'orca-check-changed-tests-'))
  const report = path.join(scratch, 'results.json')
  try {
    const result = await withSubProjectBuildLock(root, packageDir, () =>
      spawnPnpm(
        resolvePnpmCliInvocation(),
        pnpmTestArgs(packageDir, wholeSuite ? [] : files, maxWorkers, report),
        { cwd: root, stdio: 'inherit', windowsHide: true }
      )
    )
    if (result.error) {
      throw result.error
    }
    if (result.status !== 0) {
      return result.status ?? 1
    }
    if (!existsSync(report)) {
      console.error(
        `${packageDir} tests wrote no Vitest JSON report, so no selected file is proven.`
      )
      return 1
    }
    const problems = reportProblems(
      packageDir,
      path.join(root, packageDir),
      { files, wholeSuite },
      JSON.parse(readFileSync(report, 'utf8'))
    )
    for (const problem of problems) {
      console.error(problem)
    }
    return problems.length > 0 ? 1 : 0
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
