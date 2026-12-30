// Temporary: review screenshots with fictitious data only. Not for merge.
import { resolve } from 'node:path'

import { artifacts, until } from './processes.ts'

import { newTask } from './ui.ts'
import type { Stack } from './stack.ts'
import type { Scenario } from './ui.ts'
import type { Page } from 'playwright-core'

const PANEL_JOB = resolve(import.meta.dirname, '../../apps/runtime/image/panel-job.mjs')

async function call<T>(stack: Stack, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(stack.apiUrl + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${stack.token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()

  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 500)}`)

  return (text ? JSON.parse(text) : {}) as T
}

async function shoot(page: Page, name: string) {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await page.waitForTimeout(2_000)
    await page.screenshot({ path: `${artifacts}/capture-${name}-${colorScheme}.png` })
  }
  await page.emulateMedia({ colorScheme: null })
}

const PANELS = [
  ['scalar', 'Fictitious monthly spend', `export default () => ({ kind: 'scalar', title: 'Spend', value: 12840, unit: 'usd', deltaPct: 4.2, sublabel: 'sample data' })`],
  ['table', 'Fictitious services', `export default () => ({ kind: 'table', title: 'Services', columns: [{ key: 'name', label: 'Service' }, { key: 'requests', label: 'Requests', numeric: true }, { key: 'cost', label: 'Cost', numeric: true }], rows: ['api', 'web', 'worker', 'db', 'cache'].map((name, i) => ({ name: 'demo-' + name, requests: 9000 - i * 1300, cost: 320 - i * 47 })) })`],
  ['chart', 'Fictitious daily cost', `export default () => ({ kind: 'chart', type: 'area', title: 'Daily cost', xKey: 'day', stacked: true, series: [{ key: 'compute', label: 'Compute' }, { key: 'storage', label: 'Storage' }], data: Array.from({ length: 14 }, (_, i) => ({ day: 'D' + (i + 1), compute: 200 + ((i * 37) % 90), storage: 60 + ((i * 13) % 25) })) })`],
  ['chart', 'Fictitious requests', `export default () => ({ kind: 'chart', type: 'bar', title: 'Requests', xKey: 'day', series: [{ key: 'ok', label: 'OK' }, { key: 'failed', label: 'Failed' }], data: Array.from({ length: 10 }, (_, i) => ({ day: 'D' + (i + 1), ok: 500 + ((i * 111) % 300), failed: 20 + ((i * 7) % 30) })) })`],
] as const

export const captureScenarios: Scenario[] = [
  {
    name: '#9150 Board runners pin to the home page',
    run: async (page, stack) => {
      await stack.restartAgentHost(undefined, `panel=${process.execPath} ${PANEL_JOB}`)
      const boards = `/teams/${stack.teamId}/boards`
      const board = await call<{ id: string }>(stack, 'POST', boards, {
        title: 'Release health (fictitious)',
        html: '<!doctype html><p>Fictitious board</p>',
      })
      const runnerIds: string[] = []
      const runAndWait = async (id: string) => {
        await call(stack, 'POST', `${boards}/${board.id}/runners/${id}/run`)
        await until(`runner ${id} to finish`, async () => {
          const listed = await call<{ items: { id: string; data: { ranAt?: string } }[] }>(stack, 'GET', `${boards}/${board.id}/items`)

          return listed.items.some((item) => item.id === id && item.data.ranAt)
        }, 180_000)
      }
      const addRunner = async (code: string) => {
        const runner = await call<{ id?: string; runner?: { id: string } }>(stack, 'POST', `${boards}/${board.id}/runners`, { code })
        const id = runner.id ?? runner.runner?.id

        if (!id) throw new Error(`no runner id: ${JSON.stringify(runner)}`)
        runnerIds.push(id)

        return id
      }

      // Three good results, one that never ran, one that fails, one deleted after pinning.
      for (const [, , code] of PANELS.slice(0, 3)) await runAndWait(await addRunner(code))
      await addRunner(PANELS[3][2])
      await runAndWait(await addRunner(`export default () => { throw new Error('sample failure') }`))
      await runAndWait(await addRunner(PANELS[0][2].replace("title: 'Spend'", "title: 'To be deleted'")))
      const pinned = async () => {
        const layout = await call<{ personal: { runners?: unknown[] } | null }>(stack, 'GET', `/teams/${stack.teamId}/home-layout`)

        return layout.personal?.runners?.length ?? 0
      }
      const stats = () => page.getByRole('button', { name: 'Stats', exact: true }).click()
      // Stats is clicked only once the app is back, or its landing page replaces it.
      const reloadToStats = async () => {
        await page.reload()
        await page.getByText('No Bots yet').waitFor()
        await page.waitForTimeout(5_000)
        // A team without Bots reopens on the first-Bot page, with Stats still marked: leave first.
        await newTask(page)
        await stats()
        await page.getByRole('button', { name: 'Add card', exact: true }).waitFor()
      }
      const unpin = page.getByRole('button', { name: 'Unpin from home' })
      const openBoardButtons = page.getByRole('button', { name: 'Open board', exact: true })
      const shootPage = async (name: string) => {
        await shoot(page, name)
        for (const part of [1, 2]) {
          await page.mouse.wheel(0, 650)
          await page.waitForTimeout(1_500)
          await shoot(page, `${name}-scroll${part}`)
        }
        await page.mouse.wheel(0, -5_000)
      }

      // A Dashboard with one panel, so the picker shows both kinds side by side.
      const dashboards = `/teams/${stack.teamId}/dashboards`
      const older = await call<{ id?: string; dashboard?: { id: string } }>(stack, 'POST', dashboards, {
        name: 'Older dashboard (fictitious)',
        visibility: 'team',
        timeRange: { periodStart: '2026-03-01T00:00:00.000Z', periodEnd: '2026-03-31T23:59:59.999Z' },
      })

      await call(stack, 'POST', `${dashboards}/${older.id ?? older.dashboard!.id}/panels`, {
        title: 'Fictitious older panel',
        kind: 'scalar',
        code: PANELS[0][2],
      })

      await stats()
      await page.getByRole('button', { name: 'Add card', exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Pinned panel', exact: true }).click()
      await page.getByRole('button', { name: /Release health/ }).last().click()
      const checks = page.getByRole('dialog').getByRole('checkbox')

      await until('the runners to be listed', async () => (await checks.count()) === 6)
      for (let index = 0; index < 6; index++) {
        await checks.nth(index).click()
        await page.waitForTimeout(400)
      }
      await until('six pins to be saved', async () => (await pinned()) === 6)
      await shoot(page, '9150-picker')
      await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
      await call(stack, 'DELETE', `${boards}/${board.id}/runners/${runnerIds[5]}`)

      await reloadToStats()
      await page.mouse.move(700, 400)
      await until('the cards to come back after a reload', async () => (await unpin.count()) >= 5)
      await page.waitForTimeout(5_000)
      console.log(`after reload: ${await unpin.count()} unpin buttons, ${await openBoardButtons.count()} open buttons, ${await pinned()} saved pins`)
      await shootPage('9150-home')

      await openBoardButtons.first().click()
      await page.getByText('Fictitious board').or(page.getByText('Release health (fictitious)')).first().waitFor()
      await page.waitForTimeout(5_000)
      await shoot(page, '9150-open-board')
      await stats()
      await until('the cards', async () => (await unpin.count()) >= 5)
      const before = await pinned()

      // Unpin the "Spend" runner card: hover its title first, as a person would.
      await page.getByText('Spend', { exact: true }).first().hover()
      await page.waitForTimeout(800)
      const spend = await page.getByText('Spend', { exact: true }).first().boundingBox()
      const boxes = await Promise.all((await unpin.all()).map(async (button) => ({ button, box: await button.boundingBox() })))
      const own = boxes.find(({ box }) => box && spend && Math.abs(box.y - spend.y) < 30 && box.x > spend.x && box.x - spend.x < 420)

      console.log(`unpin buttons at ${JSON.stringify(boxes.map(({ box }) => box && [Math.round(box.x), Math.round(box.y)]))}, Spend at ${JSON.stringify(spend)}`)
      if (!own) throw new Error('no unpin button on the Spend card')
      await own.button.click()
      await until('one pin fewer to be saved', async () => (await pinned()) === before - 1)
      await reloadToStats()
      await page.waitForTimeout(6_000)
      if ((await pinned()) !== before - 1) throw new Error('the unpin did not survive a reload')
      console.log(`unpinned: ${before} -> ${await pinned()} pins after reload`)
      await shootPage('9150-after-unpin')
    },
  },
]
