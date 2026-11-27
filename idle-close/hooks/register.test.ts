import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const MINUTE = 60_000
// How the session was started: by the desktop app, or from a terminal.
const DESKTOP = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }
const TERMINAL = { CLAUDE_CODE_ENTRYPOINT: 'cli' }

const ran = (stdout: string) => ({
  exitCode: 0,
  stdout,
  stderr: '',
  isStdoutTruncated: false,
  isStderrTruncated: false,
})

// Stands for the host: the session's pid, how it was started, and a record of
// every command the mod ran to close it.
const world = (
  on: On,
  variables: Readonly<Record<string, string>>,
  // The CPU time, in seconds, the session's one child process has used.
  childCpu: () => number = () => 0,
) => {
  const kills: string[] = []

  mock.env(on, variables)
  on('session.info', () => ({
    value: { transcriptPath: '', platform: 'macos', isHosted: false },
  }))

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '4242' } }))
  on('process.run', (_, e) => {
    if (e.argv[0] === '/bin/ps') {
      const used = childCpu()
      const time = `${Math.floor(used / 60)}:${(used % 60).toFixed(2)}`

      return { value: ran(`    1     0   9:59.00\n 4242     1   0:05.00\n 5000  4242   ${time}\n`) }
    }

    kills.push(e.argv.join(' '))

    return { value: ran('') }
  })

  return kills
}

const START = { cwd: '/', surface: 'desktop', isInteractive: true } as const

// A slash command as the person types it at the prompt.
const typed = (args: string) =>
  ({
    command: 'idle-close',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  }) as const

test('an idle desktop session is closed after 30 minutes', async ($, on) => {
  const clock = mock.clock(on)
  const kills = world(on, DESKTOP)

  await $.session.start(START)
  await clock.advance(29 * MINUTE)
  expect(kills).toEqual([])

  await clock.advance(2 * MINUTE)
  expect(kills).toEqual(['/bin/kill -TERM 4242'])
})

test('a running turn keeps the session open', async ($, on) => {
  const clock = mock.clock(on)
  const kills = world(on, DESKTOP)

  await $.session.start(START)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await clock.advance(90 * MINUTE)
  expect(kills).toEqual([])

  await $.turn.complete({
    answer: 'done',
    durationMs: 1,
    isAborted: false,
    turnId: 't1',
    reason: 'answer',
  })
  await clock.advance(29 * MINUTE)
  expect(kills).toEqual([])

  await clock.advance(2 * MINUTE)
  expect(kills).toEqual(['/bin/kill -TERM 4242'])
})

test('a session outside the desktop app is never closed', async ($, on) => {
  const clock = mock.clock(on)
  const kills = world(on, TERMINAL)

  await $.session.start(START)
  await clock.advance(120 * MINUTE)
  expect(kills).toEqual([])
})

test('the idle time follows what the store holds', async ($, on) => {
  const clock = mock.clock(on)
  const kills = world(on, DESKTOP)

  mock.store(on, { idleMinutes: 5 })
  await $.session.start(START)
  await clock.advance(4 * MINUTE)
  expect(kills).toEqual([])

  await clock.advance(2 * MINUTE)
  expect(kills).toEqual(['/bin/kill -TERM 4242'])
})

test('a time another session stored is picked up while running', async ($, on) => {
  const clock = mock.clock(on)
  const kills = world(on, DESKTOP)
  const store: Record<string, unknown> = {}

  on('store.get', (_, e) => ({ value: store[e.key] }))
  await $.session.start(START)
  await clock.advance(10 * MINUTE)
  expect(kills).toEqual([])

  store.idleMinutes = 5
  await clock.advance(MINUTE)
  expect(kills).toEqual(['/bin/kill -TERM 4242'])
})

test('the command sets the idle minutes and saves them', async ($, on) => {
  const clock = mock.clock(on)
  const kills = world(on, DESKTOP)
  const saved: unknown[] = []

  on('store.get', () => ({ value: saved.at(-1) }))
  on('store.set', (_, e) => {
    saved.push(e.value)

    return { value: undefined }
  })
  await $.session.start(START)

  const { text } = await $.command.run(typed('5'))

  expect(text).toContain('close after 5 idle minutes')
  expect(saved).toEqual([5])

  await clock.advance(4 * MINUTE)
  expect(kills).toEqual([])

  await clock.advance(2 * MINUTE)
  expect(kills).toEqual(['/bin/kill -TERM 4242'])
})

test('the command refuses what is not a number of minutes', async ($, on) => {
  mock.clock(on)
  world(on, DESKTOP)
  const saved: unknown[] = []

  on('store.get', () => ({ value: undefined }))
  on('store.set', (_, e) => {
    saved.push(e.value)

    return { value: undefined }
  })
  await $.session.start(START)

  for (const args of ['0', 'abc', '-3', '1.5', '99999']) {
    const { text } = await $.command.run(typed(args))

    expect(text).toContain('whole number of minutes')
  }

  expect(saved).toEqual([])
})

test('the command alone reports the state', async ($, on) => {
  mock.clock(on)
  world(on, DESKTOP)

  await $.session.start(START)

  const { text } = await $.command.run(typed(''))

  expect(text).toContain('On: closes after 30 idle minutes')
})

test('background work reported at a stop survives a reload', async ($, on) => {
  const clock = mock.clock(on)
  const kills = world(on, DESKTOP)

  on('classic.Stop', () => ({}))
  await $.session.start(START)
  await $.classic.Stop({
    stop_hook_active: false,
    background_tasks: [
      { id: 'b1', type: 'subagent', status: 'running', description: 'review' },
    ],
  })
  // A reload runs session.start again with the module's variables new.
  await $.session.start(START)
  await clock.advance(90 * MINUTE)
  expect(kills).toEqual([])

  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  await clock.advance(31 * MINUTE)
  expect(kills).toEqual(['/bin/kill -TERM 4242'])
})

const DEV_SERVER = {
  id: 'b1',
  type: 'shell',
  status: 'running',
  description: 'dev server',
  command: 'npm run start',
} as const

test('a quiet background command is closed with the session', async ($, on) => {
  const clock = mock.clock(on)
  const kills = world(on, DESKTOP, () => 61.5)

  on('classic.Stop', () => ({}))
  await $.session.start(START)
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [DEV_SERVER] })
  await clock.advance(29 * MINUTE)
  expect(kills).toEqual([])

  await clock.advance(3 * MINUTE)
  expect(kills).toEqual(['/bin/kill -TERM 5000', '/bin/kill -TERM 4242'])
})

test('a working background command keeps the session open', async ($, on) => {
  const clock = mock.clock(on)
  let used = 10
  const kills = world(on, DESKTOP, () => (used += 8))

  on('classic.Stop', () => ({}))
  await $.session.start(START)
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [DEV_SERVER] })
  await clock.advance(120 * MINUTE)
  expect(kills).toEqual([])
})
