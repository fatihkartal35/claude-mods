import type { EngineInterface, Register, Timer } from 'claude-code'

// How often the idle check runs.
const TICK_MS = 60_000
const DEFAULT_IDLE_MINUTES = 30
const MAX_IDLE_MINUTES = 1440
const USAGE =
  'Give a whole number of minutes from 1 to 1440, for example /idle-close 15.'

// The key in the plugin's own store, which every session reads: a time set in
// one session reaches the others at their next check.
const MINUTES_KEY = 'idleMinutes'

// The desktop app starts each session through its own helper, and starts the
// session again when a message arrives for it. Only such a session is closed:
// a terminal session would simply be gone.
const DESKTOP_PARENT = /\/Claude[^/]*\.app\/Contents\//

type Host = { pid: string; isDesktop: boolean }

// Kept in the session's state so a reload of the mod does not forget it.
const PENDING_WORK = { plugin: 'idle-close', key: 'pendingWork' } as const

// One session per process, so the module's own variables are the session's.
const openTurns = new Set<string>()
let idleMinutes = DEFAULT_IDLE_MINUTES
let lastActivityAt: number | undefined
// Background tasks and scheduled wakeups the session reported at its last stop.
let pendingWork = 0
let isClosing = false
let host: Host | undefined
let timer: Timer | undefined

function isValidMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_IDLE_MINUTES
  )
}

// Never fails: it runs inside hooks that only observe.
async function touch($: EngineInterface): Promise<void> {
  try {
    lastActivityAt = await $.clock.now()
  } catch {
    // Keep the last known time.
  }
}

async function recallMinutes($: EngineInterface): Promise<void> {
  try {
    const stored = await $.store.get(MINUTES_KEY)

    idleMinutes = isValidMinutes(stored) ? stored : DEFAULT_IDLE_MINUTES
  } catch {
    // Keep the time in use.
  }
}

async function recallPendingWork($: EngineInterface): Promise<void> {
  try {
    pendingWork = (await $.state.get(PENDING_WORK)).value ?? 0
  } catch {
    pendingWork = 0
  }
}

async function notePendingWork(
  $: EngineInterface,
  count: number,
): Promise<void> {
  pendingWork = count

  try {
    await $.state.set(PENDING_WORK, count)
  } catch {
    // The module's own copy still holds until a reload.
  }
}

async function findHost($: EngineInterface): Promise<Host> {
  const pid = (await $.process.hookEnv()).CLAUDE_PID ?? ''

  if (!/^\d+$/.test(pid)) return { pid: '', isDesktop: false }

  const self = await $.process.run(['/bin/ps', '-o', 'ppid=', '-p', pid])
  const parentPid = self.stdout.trim()

  if (self.exitCode !== 0 || !/^\d+$/.test(parentPid)) {
    return { pid, isDesktop: false }
  }

  const parent = await $.process.run([
    '/bin/ps',
    '-o',
    'command=',
    '-p',
    parentPid,
  ])

  return {
    pid,
    isDesktop: parent.exitCode === 0 && DESKTOP_PARENT.test(parent.stdout),
  }
}

function isBusy(): boolean {
  return openTurns.size > 0 || pendingWork > 0
}

async function isIdleLongEnough($: EngineInterface): Promise<boolean> {
  if (lastActivityAt === undefined || isBusy()) return false

  return (await $.clock.now()) - lastActivityAt >= idleMinutes * 60_000
}

async function check($: EngineInterface): Promise<void> {
  if (isClosing || isBusy()) return

  // Another session may have changed the time since the last check.
  await recallMinutes($)

  if (!(await isIdleLongEnough($))) return

  host ??= await findHost($)

  if (!host.isDesktop) {
    timer?.cancel()

    return
  }

  // A turn may have started while the host was being looked up.
  if (!(await isIdleLongEnough($))) return

  isClosing = true
  const killed = await $.process.run(['/bin/kill', '-TERM', host.pid])

  if (killed.exitCode !== 0) isClosing = false
}

async function setMinutes(
  $: EngineInterface,
  minutes: number,
): Promise<string> {
  idleMinutes = minutes
  await touch($)

  try {
    await $.store.set(MINUTES_KEY, minutes)
  } catch {
    return `This session now closes after ${minutes} idle minutes. The time could not be saved, so other sessions keep theirs.`
  }

  return `Sessions now close after ${minutes} idle minutes. Other open sessions follow within a minute.`
}

async function describe($: EngineInterface): Promise<string> {
  await recallMinutes($)
  host ??= await findHost($)

  const idleFor =
    lastActivityAt === undefined
      ? 0
      : Math.floor(((await $.clock.now()) - lastActivityAt) / 60_000)
  const state = !host.isDesktop
    ? 'Off: this session was not started by the desktop app'
    : openTurns.size > 0
      ? 'Waiting: a turn is running'
      : pendingWork > 0
        ? `Waiting: ${pendingWork} background task(s) or scheduled wakeup(s)`
        : `On: closes after ${idleMinutes} idle minutes`

  return `${state}. Idle for ${idleFor} min. Process ${host.pid || 'unknown'}. Change the time with /idle-close <minutes>.`
}

async function runCommand($: EngineInterface, args: string): Promise<string> {
  const asked = args.trim()

  if (asked === '') return describe($)

  const minutes = /^\d+$/.test(asked) ? Number(asked) : undefined

  return isValidMinutes(minutes) ? setMinutes($, minutes) : USAGE
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await touch($)
    await recallMinutes($)
    await recallPendingWork($)
    timer?.cancel()
    timer = $.clock.every(TICK_MS, () => {
      void check($).catch(() => undefined)
    })

    try {
      await $.command.register({
        name: 'idle-close',
        description:
          'Show when this idle session closes, or set the idle minutes',
        argumentHint: '[minutes]',
      })
    } catch {
      // The command is optional; the timer does the work.
    }

    return next(e)
  })

  on('session.end', ($, e, next) => {
    timer?.cancel()

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    await touch($)

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    openTurns.add(e.turnId)
    await touch($)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    openTurns.delete(e.turnId)
    await touch($)

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    await touch($)

    try {
      return await next(e)
    } finally {
      await touch($)
    }
  })

  on('classic.Stop', async ($, e, next) => {
    await notePendingWork(
      $,
      (e.background_tasks?.length ?? 0) + (e.session_crons?.length ?? 0),
    )

    return next(e)
  })

  on('command.run', { command: 'idle-close' }, async ($, e) => ({
    text: await runCommand($, e.args ?? ''),
  }))
}
