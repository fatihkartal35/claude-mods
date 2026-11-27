/** How many background tasks and scheduled wakeups a session still has. */
export type PendingWork = number

// What idle-close keeps for the session, so a reload of the mod (a changed
// setting, an edit) does not forget it.
declare module 'claude-code' {
  interface PluginState {
    'idle-close': {
      /** As reported at the session's last stop. */
      pendingWork: PendingWork
    }
  }
}
