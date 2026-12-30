// Calls on the app's own computer from a Task of an end-to-end encrypted team, as the person sees
// them and as the server keeps them: the real app, backend, computer host and OpenAB, with a
// fixture agent that reports its calls as Claude Code does.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'

import { fingerprint, generateDeviceKey } from '../../apps/desktop/electron/vault/crypto.ts'
import { unwrapTeamKey } from '../../apps/desktop/electron/vault/team-key.ts'
import { agentLog } from './agent-log.ts'
import { appDeviceId } from './backend-log.ts'
import { startDesktop } from './desktop.ts'
import { rest } from './leave-helpers.ts'
import { artifacts, signInCode, stopAll, until } from './processes.ts'
import { signInScenarios } from './sign-in-scenarios.ts'
import { startStack } from './stack.ts'
import { newTask, pickAgent, send } from './ui.ts'

import type { AddressInfo } from 'node:net'

type Json = Record<string, any>
let failed = false
let desktop: any
const check = (label: string, pass: boolean) => {
  console.log(`${pass ? 'PASS' : 'FAIL'} ${label}`)
  if (!pass) failed = true
}

// The computer's `nuphos vault team keys`, answered from a file: approving a headless computer
// is not what this run checks.
const bin = join(artifacts, 'stub-bin')
const keyFile = join(bin, 'keys.json')
mkdirSync(bin, { recursive: true })
writeFileSync(join(bin, 'nuphos'), `#!/bin/sh\n[ "$1 $2 $3" = "vault team keys" ] && exec cat '${keyFile}'\nexit 1\n`)
chmodSync(join(bin, 'nuphos'), 0o755)
process.env.PATH = `${bin}:${process.env.PATH}`

try {
  console.log(`Artifacts: ${artifacts}`)
  const stack = await startStack({ backendStub: { preload: resolve(import.meta.dirname, 'cli-release-stub.ts'), env: { NUPHOS_TEAM_ENCRYPTION_ENABLED: 'true' } } })
  const { teamId } = stack
  const owner = rest(stack, stack.token) as (m: string, p: string, b?: unknown) => Promise<Json>
  const db = (body: string, ...args: string[]) =>
    JSON.parse(
      execFileSync('bun', ['-e', `import { MongoClient } from 'mongodb'
        const c = await new MongoClient(process.argv[1]).connect(); const db = c.db('nuphos_e2e'); const args = process.argv.slice(2)
        ${body}; await c.close()`, stack.mongoUri, ...args],
      { cwd: resolve(import.meta.dirname, '../../apps/backend') }).toString()) as any

  desktop = await startDesktop(stack.apiUrl)
  const page = desktop.page
  page.setDefaultTimeout(30_000)
  await page.evaluate(() => localStorage.setItem('nuphos.locale', 'en'))
  await signInScenarios[1]!.run(page, stack)

  await page.evaluate(async (id: string) => {
    const a = (window as any).api
    await a.vaultEnroll(); await a.vaultTeamRotate(id)
    await a.vaultTeamVerifyRecovery(id, await a.vaultTeamSetRecovery(id))
  }, teamId)
  const key = generateDeviceKey()
  // A teammate's first device: a person's second one waits for their own approval first.
  const mateEmail = `mate-${Date.now()}@example.com`
  await fetch(`${stack.apiUrl}/auth/email/request-code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: mateEmail }) })
  await until('the code', async () => signInCode(mateEmail))
  const signedIn = await fetch(`${stack.apiUrl}/auth/email/verify-code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: mateEmail, code: signInCode(mateEmail) }) })
  const mate = rest(stack, ((await signedIn.json()) as Json).token) as typeof owner
  const { invitation } = await owner('POST', `/teams/${teamId}/invitations`, { inviteeEmail: mateEmail })
  await mate('POST', `/invitations/${invitation.id}/accept`)
  const { device } = await mate('POST', '/vault/devices', { name: 'E2E computer', publicKey: key.publicKey.toString('base64') })
  await mate('POST', `/teams/${teamId}/vault/team-key/recipients`, { deviceId: device.id })
  await page.evaluate(async ([id, print]: string[]) => {
    const a = (window as any).api
    const waiting = (await a.vaultTeamStatus(id)).recipients.find((r: any) => r.state === 'pending')
    await a.vaultTeamApprove(id, waiting.id, print)
  }, [teamId, fingerprint(key.publicKey)])
  const state = await mate('GET', `/teams/${teamId}/vault/team-key`)
  const mine = state.recipients.find((r: Json) => r.deviceId === device.id)
  const wrap = state.versions[0].wraps.find((w: Json) => w.recipientId === mine.id)
  const teamKey = unwrapTeamKey(wrap.wrapped, teamId, 1, key.privateKey)
  writeFileSync(keyFile, JSON.stringify([{ version: 1, key: teamKey.toString('base64') }]), { mode: 0o600 })
  await owner('POST', `/teams/${teamId}/encryption`)
  await page.reload()

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<title>E2E site</title><h1>Hello</h1><p>A page with nothing private on it.</p>')
  })
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  await newTask(page)
  await pickAgent(page, 'E2E fixture agent')
  await until('the app to serve as a computer', async () => appDeviceId(stack))

  const calls = () => agentLog(stack).filter((entry) => entry.event === 'called' && entry.name === 'local_browser')
  let turn = 0
  const browse = async (args: Json, hold = '') => {
    const marker = `E2E_DELIVERY:device-${++turn}`
    await send(page, `Browse E2E_SHOWN E2E_CALL local_browser ${JSON.stringify({ label: 'Look at the page', device: appDeviceId(stack), ...args })} ${hold}${marker}`)
    await page.getByText(`ACK ${marker}`).waitFor()
    return calls().at(-1)!.result as Json
  }
  // The same, looked at after the call and before the turn ends: a conversation keeps no answers (`withoutToolOutputs`).
  const release = join(artifacts, 'release')
  const during = async (name: string, args: Json, shows: (text: string) => boolean) => {
    rmSync(release, { force: true })
    const before = calls().length
    const done = browse({ ...args }, 'E2E_WAIT_RELEASE ')
    try {
      await until('the call', async () => calls().length > before)
      let text = ''
      for (let i = 0; i < 20 && !shows(text); i++) {
        await page.waitForTimeout(500)
        await unfold()
        text = (await cards()).at(-1)?.text ?? ''
      }
      check(`during the turn: ${name} shows its input and output in words`, shows(text))
      check(`during the turn: ${name} shows no ciphertext`, !(await page.locator('body').innerText()).includes('e2e1.'))
      console.log(`during the turn, ${name}: ${JSON.stringify(text)}`)
      // The end of the card, where its output is.
      await page.locator('div[data-tool-call-id]:visible').last().evaluate((card: HTMLElement) => card.scrollIntoView({ block: 'end' }))
      await page.waitForTimeout(400)
      await page.screenshot({ path: `${artifacts}/card-during-${name.replaceAll(' ', '-')}.png` })
    } finally {
      writeFileSync(release, '')
    }
    return done
  }
  const cards = () =>
    page.locator('div[data-tool-call-id]:visible').evaluateAll((all: HTMLElement[]) =>
      all.map((one) => ({ id: one.dataset.toolCallId, text: one.innerText, running: Boolean(one.querySelector('.codex-shimmer-text')) })))
  const unfold = async () => {
    for (let i = 0; i < 40; i++) {
      const shut = page.locator('[data-chat-fold-toggle][aria-expanded="false"]:visible').first()
      if (!(await shut.count())) break
      await shut.click()
    }
    // A run of one call opens straight to its details; open any that did not.
    for (const card of await page.locator('div[data-tool-call-id]:visible').all())
      if (!/Input|Output|Error/i.test(await card.innerText())) await card.locator('button').first().click()
    await page.waitForTimeout(800)
  }

  const opened = await browse({ action: 'open', url })
  const tab = Number(/tab\W+(\d+)/.exec(JSON.stringify(opened))?.[1])
  const good = await during('the script', { action: 'eval', tab, script: '"the plan for Friday".toUpperCase()' },
    (text) => /\ninput\n[^]*the plan for Friday[^]*\noutput\n[^]*THE PLAN FOR FRIDAY/i.test(text) && text.includes('THE PLAN FOR FRIDAY'))
  const shot = await during('the screenshot', { action: 'screenshot', tab },
    (text) => /\noutput\n[^]*"type": "image"/i.test(text) && text.includes('E2E site') && text.length < 3_000)
  const bad = await browse({ action: 'eval', tab, script: 'throw new Error("no room on Saturday")' })
  writeFileSync(join(artifacts, 'answers.json'), JSON.stringify([opened, good, shot, bad], (_k, v) => (typeof v === 'string' && v.length > 400 ? `${v.slice(0, 80)} (${v.length} characters)` : v), 2))
  const picture = shot.content?.find((part: Json) => part.type === 'image')?.data as string | undefined
  check('the calls ran: one answered, one took a screenshot, one failed',
    !opened.isError && !good.isError && JSON.stringify(good).includes('THE PLAN FOR FRIDAY') && (picture?.length ?? 0) > 1_000 && bad.isError === true)

  const look = async (when: string) => {
    await unfold()
    const seen = await cards()
    writeFileSync(join(artifacts, `cards-${when}.json`), JSON.stringify(seen, null, 2))
    const holding = (words: string) => seen.filter(({ text }: Json) => text.includes(words))
    check(`${when}: exactly one card for each of the four calls (${seen.length})`, seen.length === 4)
    check(`${when}: no card is left running`, seen.length > 0 && !seen.some((c: Json) => c.running))
    check(`${when}: the call that worked shows its input in words, and not as failed`,
      holding('the plan for Friday').length === 1 && !/\nerror\n/i.test(holding('the plan for Friday')[0]!.text))
    if (holding('the plan for Friday').length !== 1) console.log(`${when}: the cards are ${JSON.stringify(seen, null, 1)}`)
    check(`${when}: the call that failed ends as failed, with its words`,
      holding('no room on Saturday').length === 1 && /\nerror\n[^]*Script failed to execute/i.test(holding('no room on Saturday')[0]!.text))
    check(`${when}: no ciphertext on screen`, !(await page.locator('body').innerText()).includes('e2e1.'))
    await page.screenshot({ path: `${artifacts}/cards-${when}.png` })
  }
  await look('live')
  await page.reload()
  await page.getByText('ACK E2E_DELIVERY:device-4').waitFor()
  await look('reopened')

  // What the server keeps.
  const holding = (words: string) => db(`const out = []
    for (const { name } of await db.listCollections().toArray())
      for await (const d of db.collection(name).find()) if (JSON.stringify(d).includes(args[0])) out.push(name)
    console.log(JSON.stringify([...new Set(out)]))`, words) as string[]
  const none = (label: string, words: string) => {
    const found = holding(words)
    check(`no document holds ${label}${found.length ? `: ${found.join(', ')}` : ''}`, found.length === 0)
  }
  none('the words of the call that worked', 'plan for Friday')
  none('the words of its answer', 'PLAN FOR FRIDAY')
  none('the words of the call that failed', 'on Saturday')
  none('the address of the page', url)
  if (picture) none('the screenshot', picture.slice(200, 260))
  const rows = db(`console.log(JSON.stringify(await db.collection('agent_device_exec_audit').find().toArray()))`) as Json[]
  writeFileSync(join(artifacts, 'activity.json'), JSON.stringify(rows, null, 2))
  check(`the activity has the four calls, without a command (${rows.length})`, rows.length === 4 && rows.every((row) => row.command === ''))

  // The activity list, as the computer's owner reads it.
  await page.getByRole('button', { name: /^Search/ }).first().click()
  await page.getByRole('combobox', { name: 'Search Bots and tasks' }).fill('User settings')
  await page.getByRole('option', { name: 'User settings' }).first().click()
  await page.getByRole('navigation').getByText('Local exec', { exact: true }).click()
  await page.getByText('Recent activity').first().waitFor()
  await page.waitForTimeout(1_500)
  const listed = async () => await page.getByText('Recent activity', { exact: true }).locator('xpath=../..').innerText()
  const untitled = (await listed()).split('Untitled task').length - 1
  check(`the activity names a task without a title, four times (${untitled}; the whole page: ${(await page.locator('body').innerText()).split('Untitled task').length - 1})`, untitled === 4)
  await page.screenshot({ path: `${artifacts}/activity-untitled.png`, animations: 'disabled' })
  await page.evaluate(([id, title, team]: string[]) => (window as any).api.agentRenameConversation(id, title, team), [rows[0]!.sessionId, 'Lunch with Robin', teamId])
  none('the title', 'Lunch with Robin')
  await page.getByRole('button', { name: 'Refresh recent activity' }).click()
  await page.waitForTimeout(1_500)
  const named = await listed()
  check('the activity shows the title of the task in words, four times', named.split('Lunch with Robin').length - 1 === 4)
  check('the activity shows no ciphertext', !(await page.locator('body').innerText()).includes('e2e1.'))
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await page.screenshot({ path: `${artifacts}/activity-${colorScheme}.png`, animations: 'disabled' })
  }
  server.close()
} catch (error) {
  failed = true
  console.error(error)
  await desktop?.page.screenshot({ path: `${artifacts}/failed.png` }).catch(() => {})
} finally {
  await desktop?.close(failed)
  await stopAll()
}
console.log(failed ? `FAIL: see ${artifacts}` : 'PASS sealed device calls')
process.exit(failed ? 1 : 0)
