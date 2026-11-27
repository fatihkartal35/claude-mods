/** A count of things a session still has running. */
export type PendingCount = number

// What idle-close keeps for the session, so a reload of the mod (a changed
// setting, an edit) does not forget it. Both are as reported at the last stop.
declare module 'claude-code' {
  interface PluginState {
    'idle-close': {
      /** Subagents, monitors, workflows and scheduled wakeups. */
      pendingWork: PendingCount
      /** Background shell commands. */
      pendingCommands: PendingCount
    }
  }
}
