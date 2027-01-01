// Remote cast API (admins only). See server/cast-routes.js.
import api from '@/services/api'
import type { APIResponse, CastAction, CastDevice, CastView } from '@/types'

const device = (id: string) => `/cast/${encodeURIComponent(id)}`

export const castService = {
  devices(refresh = false): Promise<APIResponse<CastDevice[]>> {
    return api.get('/cast', { params: refresh ? { refresh: 1 } : {} })
  },
  view(id: string): Promise<APIResponse<CastView | null>> {
    return api.get(device(id))
  },
  /** Waking a device and starting its receiver can take longer than an ordinary call. */
  send(id: string, action: CastAction, body: object = {}): Promise<APIResponse<CastView | null>> {
    return api.post(`${device(id)}/${action}`, body, { timeout: 45000 })
  },
}
