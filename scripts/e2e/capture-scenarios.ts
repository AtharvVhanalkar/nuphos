// Temporary: review screenshots with fictitious data only. Not for merge.
import { resolve } from 'node:path'

import { artifacts, until } from './processes.ts'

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

      for (const [, , code] of PANELS.slice(0, 3)) {
        const runner = await call<{ id?: string; runner?: { id: string } }>(stack, 'POST', `${boards}/${board.id}/runners`, { code })
        const id = runner.id ?? runner.runner?.id

        if (!id) throw new Error(`no runner id: ${JSON.stringify(runner)}`)
        runnerIds.push(id)
        await call(stack, 'POST', `${boards}/${board.id}/runners/${id}/run`)
        await until(`runner ${id} to finish`, async () => {
          const listed = await call<{ items: { id: string; data: { ranAt?: string } }[] }>(stack, 'GET', `${boards}/${board.id}/items`)

          return listed.items.some((item) => item.id === id && item.data.ranAt)
        }, 180_000)
      }
      const dashboards = `/teams/${stack.teamId}/dashboards`
      const dashboard = await call<{ id: string }>(stack, 'POST', dashboards, {
        name: 'Older dashboard (fictitious)',
        visibility: 'team',
        timeRange: {
          periodStart: new Date(Date.now() - 30 * 86_400_000).toISOString(),
          periodEnd: new Date().toISOString(),
        },
      })
      const [kind, title, code] = PANELS[3]

      await call(stack, 'POST', `${dashboards}/${dashboard.id}/panels`, { title, kind, code })

      await page.getByRole('button', { name: 'Stats', exact: true }).click()
      await page.getByRole('button', { name: 'Add card', exact: true }).click()
      await page.getByRole('button', { name: 'Add Pinned panel' }).first().click()
      await page.getByRole('button', { name: /Older dashboard/ }).click()
      await page.getByRole('button', { name: /Release health/ }).last().click()
      const checks = page.getByRole('dialog').getByRole('checkbox')

      await until('the panels to be listed', async () => (await checks.count()) >= 4)
      for (const index of [0, 1, 2]) await checks.nth(index).click()
      await page.waitForTimeout(1_000)
      await shoot(page, '9150-picker')
      await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
      await page.waitForTimeout(8_000)
      await shoot(page, '9150-home')
      await page.mouse.wheel(0, 700)
      await page.waitForTimeout(2_000)
      await shoot(page, '9150-home-scrolled')
    },
  },
]
