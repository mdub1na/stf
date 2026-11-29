import {useEffect, useState} from 'react'
import {appState} from '../app-state'

const empty: ReadonlySet<string> = new Set()
const pollInterval = 2000
const requestTimeout = 3000

async function loadActiveSerials(signal: AbortSignal): Promise<ReadonlySet<string>> {
  const response = await fetch('/app/api/v1/adb-tunnel/active', {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal
  })
  if (!response.ok) {
    return empty
  }
  const snapshot: {serials?: unknown} | null = await response.json()
  const serials = snapshot?.serials
  return Array.isArray(serials) && serials.every(serial => typeof serial === 'string') ? new Set(serials) : empty
}

export function useActiveAdbTunnels(): ReadonlySet<string> {
  const enabled = appState.config.adbTunnelStatusEnabled === true
  const [serials, setSerials] = useState(empty)

  useEffect(() => {
    if (!enabled) {
      return
    }
    let disposed = false
    let request: AbortController | undefined
    let nextPoll: number | undefined

    async function poll() {
      const controller = new AbortController()
      request = controller
      const timeout = window.setTimeout(() => controller.abort(), requestTimeout)
      let latest = empty
      try {
        latest = await loadActiveSerials(controller.signal)
      }
      catch {
        // A failed poll cannot establish that an earlier tunnel is still active.
      }
      finally {
        window.clearTimeout(timeout)
      }
      if (!disposed) {
        setSerials(current => current.size === latest.size && Array.from(latest).every(serial => current.has(serial)) ?
          current : latest)
        nextPoll = window.setTimeout(poll, pollInterval)
      }
    }

    poll()
    return () => {
      disposed = true
      window.clearTimeout(nextPoll)
      request?.abort()
    }
  }, [enabled])

  return enabled ? serials : empty
}
