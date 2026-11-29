import {Badge} from '@mantine/core'
import type {Device} from '@/core/devices/types'

export function AdbTunnelBadge({device, active}: {device: Device, active: boolean}) {
  if (!active || !device.present || !device.ready || device.status !== 3 || !device.owner) {
    return null
  }
  return <Badge color='teal' variant='light' size='xs' style={{flexShrink: 0}}>ADB</Badge>
}
