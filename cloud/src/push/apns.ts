// APNs（iPhone への通知）。HTTP/2 と、.p8 の鍵で作る ES256 の JWT。Node の標準機能だけで送る。
// 鍵（.p8 の中身・鍵の ID・チームの ID・アプリの識別子）は、ここには書かない。動かすときに、設定から渡す。
import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { connect } from 'node:http2'
import { parseObject, toBase64Url, type Clock } from '../shared/util.ts'
import type { PushMessage, PushResult, PushSender, PushTarget } from './types.ts'

export interface ApnsConfig {
  /** .p8 の中身（-----BEGIN PRIVATE KEY----- で始まる文字列） */
  key: string
  /** 鍵の ID（10文字） */
  keyId: string
  /** チームの ID（10文字） */
  teamId: string
  /** アプリの識別子（スマホ版の bundle id） */
  bundleId: string
}

export interface ApnsRequest {
  /** https://api.push.apple.com か、試験用の https://api.sandbox.push.apple.com */
  origin: string
  path: string
  headers: Record<string, string>
  body: string
}

/** 実際に送る部分。テストでは、送らずに、組み立てた中身だけを確かめる */
export type ApnsTransport = (request: ApnsRequest) => Promise<{ status: number; body: string }>

export const APNS_ORIGIN = { live: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' } as const

/** JWT は、20分から60分のあいだ、使い回す決まり。ここでは、40分ごとに作り直す */
const JWT_LIFE = 40 * 60

export function apnsJwt(key: KeyObject, keyId: string, teamId: string, now: number): string {
  const head = toBase64Url(JSON.stringify({ alg: 'ES256', kid: keyId })) + '.' + toBase64Url(JSON.stringify({ iss: teamId, iat: now }))
  // JWT の ES256 は、署名を「r と s を並べた 64 バイト」の形にする
  return head + '.' + toBase64Url(sign('sha256', Buffer.from(head), { key, dsaEncoding: 'ieee-p1363' }))
}

export const http2Transport: ApnsTransport = (request) =>
  new Promise((resolve, reject) => {
    const session = connect(request.origin)
    const stop = (error: Error) => {
      session.destroy()
      reject(error)
    }
    session.on('error', stop)
    session.setTimeout(10_000, () => stop(new Error('apns_timeout')))
    const stream = session.request({ ':method': 'POST', ':path': request.path, ...request.headers })
    let status = 0
    let body = ''
    stream.setEncoding('utf8')
    stream.on('response', (headers) => (status = Number(headers[':status'])))
    stream.on('data', (chunk: string) => (body += chunk))
    stream.on('error', stop)
    stream.on('end', () => {
      session.close()
      resolve({ status, body })
    })
    stream.end(request.body)
  })

// 宛先が、もう使えないときの返事（この宛先は、消す）
const INVALID_REASONS = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'])

export function createApnsSender(config: ApnsConfig, clock: Clock, transport: ApnsTransport = http2Transport): PushSender {
  const key = createPrivateKey(config.key)
  let jwt = { value: '', madeAt: -Infinity }

  return {
    async send(target: PushTarget, message: PushMessage): Promise<PushResult> {
      // トークンは、道（URL）に入るので、16進だけを通す
      if (!/^[0-9a-fA-F]{16,400}$/.test(target.token)) return 'invalid'
      const now = clock()
      if (now - jwt.madeAt >= JWT_LIFE) jwt = { value: apnsJwt(key, config.keyId, config.teamId, now), madeAt: now }
      const response = await transport({
        origin: target.sandbox ? APNS_ORIGIN.sandbox : APNS_ORIGIN.live,
        path: '/3/device/' + target.token,
        headers: {
          authorization: 'bearer ' + jwt.value,
          'apns-topic': config.bundleId,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          // 1時間たっても届けられなければ、あきらめる
          'apns-expiration': String(now + 3600),
          // 同じ種類の知らせは、1つにまとめる
          'apns-collapse-id': message.kind,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ aps: { alert: { title: message.title, body: message.body }, sound: 'default' }, kind: message.kind }),
      })
      if (response.status === 200) return 'sent'
      const reason = parseObject(response.body)?.reason
      return response.status === 410 || (typeof reason === 'string' && INVALID_REASONS.has(reason)) ? 'invalid' : 'failed'
    },
  }
}
