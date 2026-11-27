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

// The desktop app marks the sessions it starts, and starts one again when a
// message arrives for it. Only such a session is closed: a terminal session
// would simply be gone.
const DESKTOP_ENTRYPOINT = 'claude-desktop'

// A background shell command counts as working while the session's child
// processes use more CPU than this between two checks. An idle dev server
// uses about a tenth of a second a minute, a build several seconds.
const QUIET_CPU_SECONDS = 1

type Host = { pid: string; isDesktop: boolean; isWindows: boolean }
type Tree = { pids: string[]; cpuSeconds: number }

// Kept in the session's state so a reload of the mod does not forget it.
const PENDING_WORK = { plugin: 'idle-close', key: 'pendingWork' } as const
const PENDING_COMMANDS = {
  plugin: 'idle-close',
  key: 'pendingCommands',
} as const

// One session per process, so the module's own variables are the session's.
const openTurns = new Set<string>()
let idleMinutes = DEFAULT_IDLE_MINUTES
let lastActivityAt: number | undefined
// What the session reported at its last stop. Work that must not be cut off:
// subagents, monitors, workflows and scheduled wakeups.
let pendingWork = 0
// Background shell commands (a dev server, a watcher): the session closes over
// these once they have been quiet for the idle time too.
let pendingCommands = 0
// The CPU time the session's child processes had used at the last check.
let lastTreeCpu: number | undefined
let tree: Tree | undefined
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
    pendingCommands = (await $.state.get(PENDING_COMMANDS)).value ?? 0
  } catch {
    pendingWork = 0
    pendingCommands = 0
  }
}

async function notePendingWork(
  $: EngineInterface,
  work: number,
  commands: number,
): Promise<void> {
  pendingWork = work
  pendingCommands = commands
  lastTreeCpu = undefined

  try {
    await $.state.set(PENDING_WORK, work)
    await $.state.set(PENDING_COMMANDS, commands)
  } catch {
    // The module's own copies still hold until a reload.
  }
}

// `ps` prints CPU time as [days-][hours:]minutes:seconds.
function cpuSeconds(time: string): number {
  const [days, clock] = time.includes('-') ? time.split('-') : ['0', time]
  const folded = (clock ?? '')
    .split(':')
    .reduce((total, part) => total * 60 + Number(part), 0)

  return Number(days) * 86_400 + folded
}

// The session's child processes, all the way down, and the CPU time they have
// used; nothing where the process table cannot be read.
async function readTree(
  $: EngineInterface,
  rootPid: string,
): Promise<Tree | undefined> {
  const listed = await $.process.run(['/bin/ps', '-axo', 'pid=,ppid=,time='])

  if (listed.exitCode !== 0) return undefined

  const children = new Map<string, string[]>()
  const used = new Map<string, number>()

  for (const line of listed.stdout.split('\n')) {
    const [pid, parent, time] = line.trim().split(/\s+/)

    if (pid === undefined || parent === undefined || time === undefined) continue

    children.set(parent, [...(children.get(parent) ?? []), pid])
    used.set(pid, cpuSeconds(time))
  }

  const pids: string[] = []
  const waiting = [...(children.get(rootPid) ?? [])]

  for (let pid = waiting.pop(); pid !== undefined; pid = waiting.pop()) {
    pids.push(pid)
    waiting.push(...(children.get(pid) ?? []))
  }

  const total = pids.reduce((sum, pid) => sum + (used.get(pid) ?? 0), 0)

  return Number.isFinite(total) ? { pids, cpuSeconds: total } : undefined
}

// Counts background commands that are working as activity of the session.
async function noteBackgroundWork(
  $: EngineInterface,
  rootPid: string,
): Promise<void> {
  tree = await readTree($, rootPid)

  const before = lastTreeCpu

  lastTreeCpu = tree?.cpuSeconds

  if (
    tree === undefined ||
    before === undefined ||
    tree.cpuSeconds - before > QUIET_CPU_SECONDS
  ) {
    await touch($)
  }
}

async function findHost($: EngineInterface): Promise<Host> {
  const pid = (await $.process.hookEnv()).CLAUDE_PID ?? ''
  const entrypoint = await $.env.get('CLAUDE_CODE_ENTRYPOINT')
  const { platform } = await $.session.info()

  return {
    pid,
    isDesktop: /^\d+$/.test(pid) && entrypoint === DESKTOP_ENTRYPOINT,
    isWindows: platform === 'windows',
  }
}

// Windows has no signal to ask a process to end, so there it is ended outright.
function closeCommand(target: Host): string[] {
  return target.isWindows
    ? ['taskkill', '/PID', target.pid, '/F']
    : ['/bin/kill', '-TERM', target.pid]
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

  if (pendingCommands > 0) {
    host ??= await findHost($)

    // Their work cannot be measured on Windows, so there they keep it open.
    if (!host.isDesktop || host.isWindows) return

    await noteBackgroundWork($, host.pid)
  }

  if (!(await isIdleLongEnough($))) return

  host ??= await findHost($)

  if (!host.isDesktop) {
    timer?.cancel()

    return
  }

  // A turn may have started while the host was being looked up.
  if (!(await isIdleLongEnough($))) return

  isClosing = true

  // Quiet background commands go first, so none is left behind as an orphan.
  if (pendingCommands > 0 && tree !== undefined && tree.pids.length > 0) {
    await $.process.run(['/bin/kill', '-TERM', ...tree.pids])
  }

  const killed = await $.process.run(closeCommand(host))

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
        : pendingCommands === 0
          ? `On: closes after ${idleMinutes} idle minutes`
          : host.isWindows
            ? `Waiting: ${pendingCommands} background command(s)`
            : `On: closes after ${idleMinutes} idle minutes, once its ${pendingCommands} background command(s) have been quiet that long too`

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
    const tasks = e.background_tasks ?? []
    const commands = tasks.filter(task => task.type === 'shell').length

    await notePendingWork(
      $,
      tasks.length - commands + (e.session_crons?.length ?? 0),
      commands,
    )

    return next(e)
  })

  on('command.run', { command: 'idle-close' }, async ($, e) => ({
    text: await runCommand($, e.args ?? ''),
  }))
}
