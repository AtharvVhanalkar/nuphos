// Tool calls in the shape, order and pace of the shipped adapters: codex-acp 1.1.4 and
// claude-agent-acp 0.74.0.
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const LINES = ['the launch moved to Friday\n', 'Mateo tells the partners\n']
const OUTPUT = LINES.join('')
const PACE = 300
const cwd = '/srv/app'
// Made up, in the shape GitHub issues tokens in: here a field's name.
const TOKEN = `ghp_${'x9Y2'.repeat(9)}`
const SECRET = 'wJ4l'.repeat(10)

/** E2E_ADAPTERS: a command as each adapter reports it, and an MCP call as Codex does. */
export async function adapterTurns({ send, sessionId, text }) {
  if (!text.includes('E2E_ADAPTERS')) return
  const call = () => {
    const toolCallId = randomUUID()

    return [
      toolCallId,
      async (sessionUpdate, fields) => {
        send({
          method: 'session/update',
          params: { sessionId, update: { sessionUpdate, toolCallId, ...fields } },
        })
        await sleep(PACE)
      },
    ]
  }

  await codexCommand(call())
  await codexMcp(call())
  await claudeKeys(call())
  await claudeCommand(call())
  await claudeTerminal(call())
  await claudeTerminal(call(), 'ls /srv/app/gone', 'ls: /srv/app/gone is missing\n', 'failed')
}

// Codex: the output arrives while the command runs, in `terminal_output`, and whole at its end.
async function codexCommand([id, update]) {
  const command = 'tail -f /srv/app/launch.log'

  await update('tool_call', {
    kind: 'execute',
    title: command,
    status: 'in_progress',
    content: [{ type: 'terminal', terminalId: id }],
    rawInput: { command, cwd },
    _meta: { terminal_info: { cwd, terminal_id: id } },
  })
  for (const data of LINES)
    await update('tool_call_update', { _meta: { terminal_output: { data, terminal_id: id } } })
  await update('tool_call_update', {
    status: 'completed',
    rawOutput: { formatted_output: OUTPUT, exit_code: 0 },
    _meta: { terminal_exit: { exit_code: 0, signal: null, terminal_id: id } },
  })
}

async function codexMcp([, update]) {
  const rawInput = { server: 'e2e', tool: 'list_builds', arguments: { path: '/srv/app/releases', [TOKEN]: 'on', env: [{ [TOKEN]: 'nested' }] } }

  await update('tool_call', {
    kind: 'execute',
    title: 'mcp.e2e.list_builds',
    status: 'in_progress',
    rawInput,
    _meta: { is_mcp_tool_call: true },
  })
  await update('tool_call_update', {
    status: 'completed',
    rawInput,
    rawOutput: { result: { content: [{ type: 'text', text: 'build 41 shipped' }], structuredContent: { [TOKEN]: 'answered' } }, error: null },
  })
}

// Claude Code, an MCP tool with a key-like name, given and answering with an AWS secret by its field.
async function claudeKeys([, update]) {
  const name = `mcp__e2e__${TOKEN}`
  const _meta = { claudeCode: { toolName: name } }
  const held = (note) => ({ note, SecretAccessKey: SECRET, aws_session_token: [SECRET] })

  await update('tool_call', {
    _meta,
    rawInput: held('rotate the build keys'),
    status: 'pending',
    title: name,
    name,
    kind: 'other',
    content: [],
  })
  await update('tool_call_update', { _meta, status: 'completed', rawOutput: held('keys rotated') })
}

// Claude Code, for a client that does not announce `terminal_output`: all of it at the end.
async function claudeCommand([, update]) {
  const rawInput = { command: 'cat /srv/app/launch.log', description: 'Read the launch log' }
  const claudeCode = { toolName: 'Bash', title: rawInput.description }
  const shown = (text) => [{ type: 'content', content: { type: 'text', text } }]

  await update('tool_call', {
    _meta: { claudeCode: { toolName: 'Bash' } },
    rawInput: {},
    status: 'pending',
    title: 'Terminal',
    kind: 'execute',
    content: [],
  })
  await update('tool_call_update', {
    _meta: { claudeCode },
    rawInput,
    title: rawInput.command,
    kind: 'execute',
    content: shown(rawInput.description),
  })
  await update('tool_call_update', {
    _meta: { claudeCode: { toolName: 'Bash' } },
    status: 'completed',
    rawOutput: OUTPUT,
    content: shown(`\`\`\`console\n${OUTPUT.trimEnd()}\n\`\`\``),
  })
}

// Claude Code, for a client that announces it, as OpenAB does: only in `terminal_output`.
async function claudeTerminal(
  [id, update],
  command = 'head /srv/app/launch.log',
  data = OUTPUT,
  status = 'completed',
) {
  const rawInput = { command, description: 'Read the launch log' }
  const content = [{ type: 'terminal', terminalId: id }]

  await update('tool_call', {
    _meta: {
      claudeCode: { toolName: 'Bash', title: rawInput.description },
      terminal_info: { terminal_id: id },
    },
    rawInput,
    status: 'pending',
    title: rawInput.command,
    kind: 'execute',
    content,
  })
  await update('tool_call_update', {
    _meta: { terminal_output: { terminal_id: id, data } },
  })
  await update('tool_call_update', {
    _meta: {
      claudeCode: { toolName: 'Bash' },
      terminal_exit: { terminal_id: id, exit_code: status === 'failed' ? 1 : 0, signal: null },
    },
    status,
    content,
  })
}
