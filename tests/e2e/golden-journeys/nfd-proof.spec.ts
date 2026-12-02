import { writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { expect } from '@stablyai/playwright-test'
import { test } from '../desktop/electron-fixtures/orca-app'
import { waitForSessionReady } from '../desktop/renderer-probes/store'
import {
  activateGoldenWorktree,
  cleanupGoldenWorktree,
  createGoldenWorktree,
  openGoldenSourceControl
} from './golden-source-control'
import { openFileExplorer } from '../editor/file-explorer/file-explorer'

const phase = process.env.QA_NFD_PHASE
const out = process.env.QA_NFD_SCREENSHOTS ?? '/tmp'
const nfd = (name: string) => name.normalize('NFD')

test('Explorer filters on the composed spelling and opens the listed file', async ({
  orcaPage: page,
  testRepoPath,
  registerPostElectronShutdownCleanup
}) => {
  test.skip(phase !== 'baseline-search' && phase !== 'search')
  const fixture = createGoldenWorktree(testRepoPath, 'unicode-search')
  registerPostElectronShutdownCleanup(async () => cleanupGoldenWorktree(testRepoPath, fixture))
  writeFileSync(join(fixture.worktreePath, nfd('회의록.md')), '# Weekly notes\n')
  writeFileSync(join(fixture.worktreePath, '메모.md'), '# Notes\n')
  await page.setViewportSize({ width: 1120, height: 760 })
  await waitForSessionReady(page)
  await activateGoldenWorktree(page, testRepoPath, fixture.worktreePath)
  await openFileExplorer(page)
  const row = page.locator('[data-file-explorer-row]').filter({ hasText: nfd('회의록.md') })
  await expect(row).toBeVisible()
  const filter = page.locator('[data-explorer-query-input="files"]')
  await expect(filter).toBeVisible()
  await filter.fill('회의')
  if (phase === 'baseline-search') {
    await expect(page.getByText('No files match this filter', { exact: true })).toBeVisible()
  } else {
    await expect(row).toBeVisible()
    await expect(page.locator('[data-file-explorer-row]').filter({ hasText: '메모.md' })).toHaveCount(0)
    await row.click()
    await expect(page.locator('[data-tab-id]').filter({ hasText: nfd('회의록.md') })).toHaveCount(1)
  }
  const right = await filter.boundingBox()
  if (!right) throw new Error('Missing Explorer input rectangle')
  await page.screenshot({
    path: join(out, phase + '.png'),
    clip: { x: Math.max(0, right.x - 20), y: right.y - 10, width: Math.min(1100 - right.x, right.width + 38), height: 200 }
  })
})

for (const order of ['explorer-first', 'source-control-first', 'legacy-tab'] as const) {
  test('one editor tab for the same file ' + order, async ({
    orcaPage: page,
    testRepoPath,
    registerPostElectronShutdownCleanup
  }) => {
    test.skip(process.platform !== 'darwin' || (phase !== 'baseline-editor' && phase !== 'editor'))
    test.skip(order === 'legacy-tab' && phase !== 'editor')
    const name = '팀-메모.md'
    const fixture = createGoldenWorktree(testRepoPath, 'unicode-editor')
    registerPostElectronShutdownCleanup(async () => cleanupGoldenWorktree(testRepoPath, fixture))
    execFileSync('git', ['config', 'core.precomposeunicode', 'true'], { cwd: fixture.worktreePath })
    writeFileSync(join(fixture.worktreePath, nfd(name)), '# Team notes\n')
    writeFileSync(join(fixture.worktreePath, 'another-file.txt'), 'Another file\n')
    await page.setViewportSize({ width: 1120, height: 760 })
    await waitForSessionReady(page)
    await activateGoldenWorktree(page, testRepoPath, fixture.worktreePath)

    const openFromExplorer = async (keep: boolean) => {
      await openFileExplorer(page)
      const row = page.locator('[data-file-explorer-row]').filter({ hasText: nfd(name) })
      await expect(row).toBeVisible()
      if (keep) await row.dblclick()
      else await row.click()
    }
    const openFromSourceControl = async (keep: boolean) => {
      await openGoldenSourceControl(page, testRepoPath, fixture)
      const row = page.getByTestId('source-control-entry').filter({ hasText: name })
      await expect(row).toBeVisible()
      if (keep) await row.dblclick()
      else await row.click()
    }
    const tabs = page.locator('[data-tab-id]').filter({ hasText: /팀-메모|팀-메모/ })
    const selectOtherFile = async () => {
      await page.evaluate((filePath) => {
        const state = window.__store!.getState()
        state.openFile({ filePath, relativePath: 'another-file.txt', language: 'plaintext', mode: 'edit', worktreeId: state.activeWorktreeId! }, { preview: false })
      }, join(fixture.worktreePath, 'another-file.txt'))
      await expect(page.locator('[data-tab-id][data-active="true"]').filter({ hasText: 'another-file.txt' })).toBeVisible()
    }
    if (order === 'explorer-first') {
      await openFromExplorer(true)
      await expect(tabs).toHaveCount(1)
      await selectOtherFile()
      await openFromSourceControl(false)
    } else if (order === 'source-control-first') {
      await openFromSourceControl(true)
      await expect(tabs).toHaveCount(1)
      await selectOtherFile()
      await openFromExplorer(false)
    } else {
      await page.evaluate(({ filePath, relativePath }) => {
        const state = window.__store!.getState()
        state.openFile({ filePath, relativePath, language: 'markdown', mode: 'edit', worktreeId: state.activeWorktreeId! }, { preview: false })
      }, { filePath: join(fixture.worktreePath, name), relativePath: name })
      await expect(tabs).toHaveCount(1)
      await selectOtherFile()
      await openFromExplorer(false)
      await expect(tabs.and(page.locator('[data-active="true"]'))).toBeVisible()
      await selectOtherFile()
      await openFromSourceControl(false)
    }
    await expect(tabs.and(page.locator('[data-active="true"]'))).toBeVisible()
    await expect(tabs).toHaveCount(phase === 'baseline-editor' ? 2 : 1)
    const first = await tabs.first().boundingBox()
    const last = await tabs.last().boundingBox()
    if (!first || !last) throw new Error('Missing tab rectangle')
    await page.screenshot({
      path: join(out, phase + '-' + order + '.png'),
      clip: { x: first.x, y: first.y, width: last.x + last.width - first.x, height: first.height }
    })
  })
}
