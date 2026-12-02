// FCM（Android への通知）。HTTP v1。サービスアカウントの鍵で JWT を作り、それを、送るための合い札（アクセストークン）に替える。
// 鍵（サービスアカウントの JSON）は、ここには書かない。動かすときに、設定から渡す。
import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { fetchCall, type HttpCall } from '../payments/types.ts'
import { parseObject, toBase64Url, type Clock } from '../shared/util.ts'
import type { PushMessage, PushResult, PushSender, PushTarget } from './types.ts'

/** サービスアカウントの JSON のうち、使うもの */
export interface FcmConfig {
  project_id: string
  client_email: string
  private_key: string
  private_key_id?: string
}

// 宛先は、決まったものだけ（サービスアカウントの JSON に書いてある宛先は、使わない）
export const FCM_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'
export const fcmSendUrl = (projectId: string): string => 'https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(projectId) + '/messages:send'

export function fcmJwt(key: KeyObject, config: Pick<FcmConfig, 'client_email' | 'private_key_id'>, now: number): string {
  const header = { alg: 'RS256', typ: 'JWT', ...(config.private_key_id ? { kid: config.private_key_id } : {}) }
  const claims = { iss: config.client_email, scope: FCM_SCOPE, aud: FCM_TOKEN_URL, iat: now, exp: now + 3600 }
  const head = toBase64Url(JSON.stringify(header)) + '.' + toBase64Url(JSON.stringify(claims))
  return head + '.' + toBase64Url(sign('sha256', Buffer.from(head), key))
}

/** サービスアカウントの JSON を読む。形が違えば null */
export function parseFcmConfig(json: string): FcmConfig | null {
  const value = parseObject(json)
  if (!value || typeof value.project_id !== 'string' || typeof value.client_email !== 'string' || typeof value.private_key !== 'string') return null
  return { project_id: value.project_id, client_email: value.client_email, private_key: value.private_key, private_key_id: typeof value.private_key_id === 'string' ? value.private_key_id : undefined }
}

export function createFcmSender(config: FcmConfig, clock: Clock, http: HttpCall = fetchCall): PushSender {
  const key = createPrivateKey(config.private_key)
  let access = { value: '', expires: -Infinity }

  async function accessToken(now: number): Promise<string | null> {
    if (now < access.expires) return access.value
    const response = await http({
      method: 'POST',
      url: FCM_TOKEN_URL,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: fcmJwt(key, config, now) }).toString(),
    })
    const answer = response.status === 200 ? parseObject(response.body) : null
    if (!answer || typeof answer.access_token !== 'string') return null
    const life = typeof answer.expires_in === 'number' ? answer.expires_in : 3600
    // 切れる少し前に、取り直す
    access = { value: answer.access_token, expires: now + life - 60 }
    return access.value
  }

  return {
    async send(target: PushTarget, message: PushMessage): Promise<PushResult> {
      const token = await accessToken(clock())
      if (!token) return 'failed'
      const response = await http({
        method: 'POST',
        url: fcmSendUrl(config.project_id),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: {
            token: target.token,
            notification: { title: message.title, body: message.body },
            data: { kind: message.kind },
            android: { priority: 'HIGH', collapse_key: message.kind },
          },
        }),
      })
      if (response.status === 200) return 'sent'
      // 宛先が、もう使えないとき（アプリを消した、など）。この宛先は、消す
      const error = parseObject(response.body)?.error
      const text = JSON.stringify(error ?? '')
      const invalid = response.status === 404 || text.includes('UNREGISTERED') || (response.status === 400 && text.includes('registration token'))
      return invalid ? 'invalid' : 'failed'
    },
  }
}
