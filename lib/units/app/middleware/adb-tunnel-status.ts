import type {RequestHandler} from 'express'
import dbapi from '../../../db/api.js'
import type {UserDocument} from '../../../types/stf.js'

export default function adbTunnelStatus(gatewayOrigin: string): RequestHandler {
  const origin = URL.parse(gatewayOrigin)
  if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.username ||
      origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('STF_ADB_TUNNEL_GATEWAY_URL must be the private gateway HTTP or HTTPS origin')
  }
  const url = new URL('/internal/v1/active', origin)

  return async function(req, res) {
    const user = req.user as UserDocument | undefined
    if (!user?.groups) {
      res.sendStatus(403)
      return
    }

    try {
      const response = await fetch(url, {
        headers: {Accept: 'application/json'}, redirect: 'error', signal: AbortSignal.timeout(1500)
      })
      if (!response.ok) {
        await response.body?.cancel()
        res.sendStatus(502)
        return
      }
      const snapshot = await response.json() as {devices?: unknown} | null
      if (!Array.isArray(snapshot?.devices)) {
        res.sendStatus(502)
        return
      }
      const active = new Map<string, Set<string>>()
      for (const entry of snapshot.devices) {
        if (typeof entry?.serial !== 'string' || typeof entry.ownerEmail !== 'string') {
          res.sendStatus(502)
          return
        }
        const owners = active.get(entry.serial) ?? new Set<string>()
        owners.add(entry.ownerEmail)
        active.set(entry.serial, owners)
      }

      const devices = active.size ? await dbapi.loadDevices(user.groups.subscribed) : []
      // Match the visibility of STF's own Remote Debug state.
      const serials = devices
        .filter(device => device.present && device.status === 3 && device.ready && device.owner &&
          (device.owner.email === user.email || user.privilege === 'admin') &&
          active.get(device.serial)?.has(device.owner.email))
        .map(device => device.serial)
      res.json({serials})
    }
    catch {
      res.sendStatus(502)
    }
  }
}
