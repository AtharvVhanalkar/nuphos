// The same turns in an end-to-end encrypted team and, with E2E_TEAM=unencrypted, in one that is
// not: an approval, MCP calls and a terminal command, on the real app, backend, computer host and
// OpenAB, with a fixture agent.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { openField } from '../../apps/desktop/electron/vault/envelope.ts'
import { fingerprint, generateDeviceKey } from '../../apps/desktop/electron/vault/crypto.ts'
import { unwrapTeamKey } from '../../apps/desktop/electron/vault/team-key.ts'
import { agentEvents, agentLog } from './agent-log.ts'
import { startDesktop } from './desktop.ts'
import { rest } from './leave-helpers.ts'
import { artifacts, signInCode, stopAll, until } from './processes.ts'
import { signInScenarios } from './sign-in-scenarios.ts'
import { startStack } from './stack.ts'
import { newTask, pickAgent, send, transcriptPost } from './ui.ts'

type Json = Record<string, any>
const encrypted = process.env.E2E_TEAM !== 'unencrypted'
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
  // A server offers encryption only once it is switched on.
  const stack = await startStack({
    backendStub: { preload: resolve(import.meta.dirname, 'cli-release-stub.ts'), env: { NUPHOS_TEAM_ENCRYPTION_ENABLED: 'true' } },
  })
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

  let teamKey = Buffer.alloc(0)
  if (encrypted) {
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
  teamKey = unwrapTeamKey(wrap.wrapped, teamId, 1, key.privateKey)
  writeFileSync(keyFile, JSON.stringify([{ version: 1, key: teamKey.toString('base64') }]), { mode: 0o600 })
  await owner('POST', `/teams/${teamId}/encryption`)
  }
  await page.reload()

  const did = (event: string) =>
    until(`the agent to log ${event}`, async () => agentEvents(stack).includes(event), 60_000).then(() => true, () => false)

  // The team's only Bot, found by its row: a Bot's name is not sealed yet, so the team does not
  // keep it. It asks before it runs a tool.
  await newTask(page)
  await pickAgent(page, 'E2E fixture agent')
  await page.getByRole('tab', { name: 'Bots' }).click()
  await page.getByRole('button', { name: 'New Bot', exact: true }).click()
  await page.getByRole('textbox', { name: 'Bot name' }).fill('E2E Bot')
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await transcriptPost(page, 'POSTED E2E_DELIVERY:missing').waitFor()
  const [chat] = db(`console.log(JSON.stringify(await db.collection('agent_conversations').find({ 'agentSessionIds.0': { $exists: true } }).toArray()))`) as Json[]
  const sessionId = chat!.agentSessionIds[0] as string
  await owner('PUT', '/agent/auto-mode/bypass', { sessionId, bypass: false })
  const openBot = async () => {
    await page.getByRole('tab', { name: /^Bots/ }).click()
    await page.locator('aside [data-sidebar-row]').first().click()
    await page.locator('[aria-placeholder^="Message "]').waitFor()
  }
  const inWords = (text: string) => ['Clear the build cache', '/srv/app/build', 'recursive'].every((word) => text.includes(word)) && !text.includes('e2e1.')
  // The fixture asks to run this: what it is given is the words looked for below.
  const ASK = 'E2E_PERMISSION_TITLED'
  const row = page.locator('[data-inbox-question^="tool-approval:"]').first()

  /** What the server sends of the turn that is running, from its first frame to its end. */
  const attach = async () => {
    let streamId = ''
    await until('the running turn', async () => (streamId = (await owner('GET', `/agent/conversations/${sessionId}?teamId=${teamId}`)).activeRun?.streamId ?? ''))
    const response = await fetch(`${stack.apiUrl}/agent/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${stack.token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ id: sessionId, teamId, streamId, messages: [], resume: true, resumeFrom: 0 }),
    })
    if (!response.ok) throw new Error(`attaching answered ${response.status}`)
    return response.text()
  }
  const short = (text: string) => text.replace(/(e2e1\.\d+\.[\w-]{8})[\w-]+/g, '$1…')

  // 1. An approval, a terminal command and an MCP call in one turn, approved in the Inbox.
  await openBot()
  await send(page, `Run a command. ${ASK} E2E_ADAPTERS E2E_DELIVERY:turn-allow`)
  const chatCard = page.locator('[data-decision-card][data-tool-approval]')
  await chatCard.waitFor({ timeout: 60_000 })
  const inChat = await chatCard.innerText()
  await page.screenshot({ path: `${artifacts}/1-chat.png` })
  check('the approval card in the chat shows what the tool is given in words', inChat.includes('/srv/app/build') && !inChat.includes('e2e1.'))
  const heading = encrypted ? 'mcp__e2e__clear_build' : 'Clear the build cache'
  check(`the approval card in the chat is headed with "${heading}"`, (inChat.split('\n').find((line) => line.includes('Authorization required')) ?? '').includes(heading))
  const live = attach()
  live.catch(() => {})
  await page.getByRole('tab', { name: 'Inbox' }).click()
  await row.waitFor({ timeout: 60_000 })
  await row.click()
  const inInbox = await page.locator('article[data-tool-approval]').innerText()
  await page.screenshot({ path: `${artifacts}/2-inbox.png` })
  check('the approval card in the Inbox shows it in words', inWords(inInbox))
  await page.getByRole('button', { name: 'Approve once', exact: true }).click()
  check('approving lets the turn go on to its end', await did('permission-allow E2E_DELIVERY:turn-allow') && await did('finish E2E_DELIVERY:turn-allow'))
  const stream = await Promise.race([live, new Promise<string>((_, reject) => setTimeout(() => reject(new Error('the live stream did not end')), 60_000))])
  writeFileSync(`${artifacts}/stream.txt`, stream)

  // 2. Denied.
  await openBot()
  await send(page, `Run it again. ${ASK} E2E_DELIVERY:turn-deny`)
  await page.getByRole('tab', { name: 'Inbox' }).click()
  await row.waitFor({ timeout: 60_000 })
  await row.click()
  await page.getByRole('button', { name: 'Deny', exact: true }).click()
  check('denying stops it', await did('permission-reject E2E_DELIVERY:turn-deny') && await did('finish E2E_DELIVERY:turn-deny'))

  // 3. One of Nuphos's own MCP tools, really called.
  await openBot()
  await send(page, `Look E2E_SHOWN E2E_CALL channel_read ${JSON.stringify({ label: 'Read what Ada wrote on Friday', channelId: chat!.sessionId, limit: 5 })} E2E_DELIVERY:turn-read`)
  const read = await did('finish E2E_DELIVERY:turn-read')
  const answer = agentLog(stack).findLast((entry) => entry.event === 'called' && entry.name === 'channel_read')?.result as Json | undefined
  check("a call to one of Nuphos's tools runs and answers", read && !!answer?.content && !answer.isError)

  // 4. What was stored.
  const steps = () => (db(`console.log(JSON.stringify(await db.collection('agent_messages').find().toArray()))`) as Json[])
    .flatMap((message) => (message.parts ?? message.message?.parts ?? []) as Json[]).filter((part) => part?.toolCallId)
  await until('the last turn to be stored', async () => JSON.stringify(steps()).includes('channel_read'))
  const calls = steps()
  const open = (value: unknown): unknown => {
    if (typeof value === 'string' && value.startsWith('e2e1.'))
      return openField(() => teamKey, { teamId, kind: 'message', recordId: sessionId, field: 'text' }, value)
    if (Array.isArray(value)) return value.map(open)
    return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, open(v)])) : value
  }
  for (const { type, toolName, title, state, input } of calls) console.log(`  stored: ${short(JSON.stringify({ type, toolName, title, state, input }))}`)
  const inputs = JSON.stringify(calls.map(({ input }) => open(input)))
  check('the stored inputs of the approval, the command and both MCP calls read whole',
    ['Clear the build cache', '/srv/app/build', 'tail -f /srv/app/launch.log', '/srv/app/releases', 'Read what Ada wrote on Friday'].every((words) => inputs.includes(words)))
  const names = JSON.stringify(calls.map(({ input: _input, output: _output, ...rest }) => rest))
  check("Codex's MCP call and the call to Nuphos's tool keep the names of their tools", ['list_builds', 'channel_read'].every((name) => names.includes(name)))
  const asked = calls.filter(({ input }) => JSON.stringify(open(input)).includes('/srv/app/build')).map(({ toolName }) => toolName)
  check(`Claude Code's MCP call is stored under the title it was asked for with: ${JSON.stringify(asked)}`, asked.length === 2 && asked.every((one) => String(one).includes(heading)))
  const lines = ['the launch moved to Friday', 'Mateo tells the partners']
  const whole = (value: unknown) => lines.every((line) => JSON.stringify(value ?? '').includes(line))
  const events = stream.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)) as Json)
  const deltas = events.filter(({ type }) => type === 'tool-output-delta')
  // The transcript keeps no tool's output in any team, so what each call answered is read off the stream.
  const answers = (call: string) => {
    const ids = events.filter(({ type, input }) => type === 'tool-input-available' && JSON.stringify(open(input)).includes(call)).map(({ toolCallId }) => toolCallId)
    return JSON.stringify(open(events.filter(({ type, toolCallId }) => type === 'tool-output-available' && ids.includes(toolCallId)).map(({ output }) => output)))
  }
  check("Codex's command ends with its output whole", lines.every((line) => answers('tail -f /srv/app/launch.log').includes(line)))
  check("Claude Code's command ends with its output whole", lines.every((line) => answers('cat /srv/app/launch.log').includes(line)))
  check("Codex's MCP call ends with its answer", answers('/srv/app/releases').includes('build 41 shipped'))
  check('the allowed call ends with its answer', answers('/srv/app/build').includes('freed 3 folders'))
  // Claude Code's form in OpenAB, which announces `terminal_output`: the output comes only live.
  const announced = agentLog(stack).filter(({ event }) => event === 'capabilities').map(({ detail }) => detail as Json).find((one) => one?._meta?.terminal_output)
  check(`OpenAB announces terminal_output: ${JSON.stringify(announced)}`, !!announced)
  const errorOf = (call: string) => {
    const ids = events.filter(({ type, input }) => type === 'tool-input-available' && JSON.stringify(open(input)).includes(call)).map(({ toolCallId }) => toolCallId)
    return JSON.stringify(open(events.filter(({ type, toolCallId }) => type === 'tool-output-error' && ids.includes(toolCallId)).map(({ errorText }) => errorText)))
  }
  const [ended, broke] = [answers('head /srv/app/launch.log'), errorOf('ls /srv/app/gone')]
  console.log(`  a command with terminal_output only ends with ${ended}, a failed one with ${broke}`)
  if (encrypted) {
    check('a command whose output came only as terminal_output ends with it whole', lines.every((line) => ended.includes(line)))
    check('a failed one ends with it too', broke.includes('/srv/app/gone is missing'))
  }

  const holding = (words: string) => db(`const out = new Set()
    for (const { name } of await db.listCollections().toArray())
      for await (const d of db.collection(name).find()) if (JSON.stringify(d).includes(args[0])) out.add(name)
    console.log(JSON.stringify([...out]))`, words) as string[]
  const said = ['/srv/app/build', 'Clear the build cache', '/srv/app/launch.log', 'Read the launch log', '/srv/app/releases', 'Ada wrote on Friday', 'moved to Friday', 'Mateo tells', 'build 41 shipped', 'freed 3 folders', '/srv/app/gone']
  // A field named like a provider's key, in Codex's MCP call and in its answer: the same in both teams.
  const token = `ghp_${'x9Y2'.repeat(9)}`
  const marked = (text: string, times: number) => text.split('[REDACTED:github-token]').length - 1 >= times
  const heldBy = holding(token)
  check(`no document holds the key-like field name${heldBy.length ? `: ${heldBy.join(', ')}` : ''}`, heldBy.length === 0)
  check('the stream does not hold it', !stream.includes(token))
  const mcpInput = JSON.stringify(calls.map(({ input }) => open(input)).filter((input) => JSON.stringify(input).includes('/srv/app/releases')))
  console.log(`  the MCP call as stored: ${mcpInput}\n  its answer as streamed: ${answers('/srv/app/releases')}`)
  check('the stored input has the marker in its place, at the top and nested', marked(mcpInput, 2) && mcpInput.includes('"on"') && mcpInput.includes('"nested"'))
  check('so does the answer', /\[REDACTED:github-token\]\\*":\\*"answered/.test(answers('/srv/app/releases')))
  // A tool named like a key, given and answering with an AWS secret under its field's name.
  const secret = 'wJ4l'.repeat(10)
  const secretBy = holding(secret)
  check(`no document holds the AWS secret${secretBy.length ? `: ${secretBy.join(', ')}` : ''}`, secretBy.length === 0)
  const keyCalls = calls.filter(({ input }) => JSON.stringify(open(input)).includes('rotate the build keys'))
  const keyInput = JSON.stringify(keyCalls.map(({ input }) => open(input)))
  const keyAnswer = answers('rotate the build keys')
  console.log(`  the key call as stored: ${keyInput} under ${JSON.stringify(keyCalls.map(({ toolName, title }) => ({ toolName, title })))}\n  its answer as streamed: ${keyAnswer}`)
  const twice = (text: string) => text.split('[REDACTED:aws-secret]').length - 1 >= 2
  check('its stored input has a marker in place of each secret', twice(keyInput))
  check('so does its answer', keyAnswer.includes('keys rotated') && twice(keyAnswer))
  const opened = JSON.stringify(open(events))
  check('the stream holds neither, sealed or not', !opened.includes(secret) && !opened.includes(token))
  check('the call is stored under its redacted name', keyCalls.length > 0 && JSON.stringify(keyCalls.map(({ input: _input, output: _output, ...rest }) => rest)).includes('[REDACTED:github-token]'))
  if (encrypted) {
    for (const words of said) {
      const found = holding(words)
      check(`no document holds "${words}"${found.length ? `: ${found.join(', ')}` : ''}`, found.length === 0)
    }
    check('no command output is streamed while the command runs', deltas.length === 0)
    check('the stream of the first turn is sealed and holds none of these words', stream.includes('e2e1.') && !said.some((words) => stream.includes(words)))
  } else {
    const found = holding('e2e1.')
    check(`no document holds sealed text${found.length ? `: ${found.join(', ')}` : ''}`, found.length === 0)
    const live = [...new Set(deltas.map(({ toolCallId }) => toolCallId))]
    const before = (id: unknown) => {
      const end = events.findIndex((event) => event.type === 'tool-output-available' && event.toolCallId === id)
      return whole(events.slice(0, end < 0 ? undefined : end).filter((event) => event.type === 'tool-output-delta' && event.toolCallId === id).map(({ delta }) => delta).join(''))
    }
    const failedLive = deltas.map(({ delta }) => delta).join('').includes('/srv/app/gone is missing')
    check('the output of the commands with live output is streamed before they end', live.length === 3 && live.filter(before).length === 2 && failedLive)
    check('the stream holds no sealed text', !stream.includes('e2e1.'))
  }

  // 5. The app after a restart, from what was stored.
  await page.reload()
  await openBot()
  await page.getByText('E2E_DELIVERY:turn-read').first().waitFor({ timeout: 60_000 })
  await page.waitForTimeout(3000)
  check('the reopened chat shows the words and no ciphertext', !(await page.locator('body').innerText()).includes('e2e1.'))
  await page.screenshot({ path: `${artifacts}/3-reopened.png` })
} catch (error) {
  failed = true
  console.error(error)
  await desktop?.page.screenshot({ path: `${artifacts}/failed.png` }).catch(() => {})
} finally {
  await desktop?.close(failed)
  await stopAll()
}
console.log(failed ? `FAIL: see ${artifacts}` : `PASS ${encrypted ? 'encrypted' : 'unencrypted'} team`)
process.exit(failed ? 1 : 0)
