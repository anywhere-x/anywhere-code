import type { Request } from 'express'
import { newRequestId } from '@anywhere-x/engine-sdk'
import { authService } from '../services/auth-service'
import { defaultUserId } from '../services/default-user'
import type { DeviceDetail } from '../services/device-resolver'
import { connectProductDevice } from '../services/device-runtime-client'
import { engineFailure } from '../services/engine/context'
import { isEngineHostedDevice } from '../services/engine-hosted-device-config'
import { openEngineHostedDevice, type DeviceOperations } from '../services/ws-device-files'
import { enginePrincipalForRequest } from './engine-connections'

/** Select how to reach the owned device. Both transports execute on that device. */
export function connectDeviceOperations(req: Request, owner: string, detail: DeviceDetail, root: string,
  timeoutMs?: number): Promise<DeviceOperations> {
  const selection = { authorizationContextId: newRequestId(), timeoutMs }
  if (!isEngineHostedDevice(detail)) return connectProductDevice(detail.device_id, owner, root, selection)

  const principal = enginePrincipalForRequest(req)
  const headers = structuredClone({ cookie: req.headers.cookie, authorization: req.headers.authorization,
    'x-ls-token': req.headers['x-ls-token'] })
  const assertPrincipalCurrent = async () => {
    const currentOwner = principal.authentication_mode === 'authenticated_user'
      ? (await authService.requireUser(headers)).userId : defaultUserId()
    if (currentOwner !== principal.owner_user_id) {
      engineFailure('ENGINE_OWNER_MISMATCH', 'The current product account changed', 403)
    }
  }
  return openEngineHostedDevice(detail, principal, assertPrincipalCurrent, selection)
}
