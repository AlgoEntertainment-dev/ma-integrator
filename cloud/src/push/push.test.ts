import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { HttpCall } from '../payments/types.ts'
import type { LogFields, Logger } from '../shared/util.ts'
import { createApnsSender, type ApnsRequest } from './apns.ts'
import { createFcmSender, parseFcmConfig } from './fcm.ts'
import { createPushSender } from './sender.ts'
import { NOTIFY_TEXT, type PushMessage } from './types.ts'

// どの鍵も、試験のために、その場で作ったもの（本物の鍵ではない）
const NOW = 1_800_000_000
const MESSAGE: PushMessage = { title: 'テストのアプリ', body: NOTIFY_TEXT.approval, kind: 'approval' }
const APNS_TOKEN = 'ab'.repeat(32)
const part = (jwt: string, index: number) => JSON.parse(Buffer.from(jwt.split('.')[index], 'base64url').toString())

describe('決まった文', () => {
  it('通知の文面は、この4つだけ', () => {
    expect(NOTIFY_TEXT).toEqual({ done: '作業が終わりました', approval: '承認を待っています', budget: '予算の上限に達しました', play: '開く準備ができました', watch: '確かめてほしいことがあります' })
  })
})

describe('APNs', () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const config = { key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, keyId: 'KEYID12345', teamId: 'TEAMID1234', bundleId: 'com.example.remote' }

  function sender(answer: { status: number; body?: unknown } = { status: 200 }) {
    const requests: ApnsRequest[] = []
    let now = NOW
    const apns = createApnsSender(config, () => now, async (request) => {
      requests.push(request)
      return { status: answer.status, body: answer.body === undefined ? '' : JSON.stringify(answer.body) }
    })
    return { apns, requests, advance: (seconds: number) => (now += seconds) }
  }

  it('送る中身：宛先・道・ヘッダー・本文', async () => {
    const { apns, requests } = sender()
    expect(await apns.send({ provider: 'apns', token: APNS_TOKEN, sandbox: false }, MESSAGE)).toBe('sent')
    const request = requests[0]
    expect(request.origin).toBe('https://api.push.apple.com')
    expect(request.path).toBe('/3/device/' + APNS_TOKEN)
    const { authorization, ...headers } = request.headers
    expect(headers).toEqual({
      'apns-topic': 'com.example.remote',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(NOW + 3600),
      'apns-collapse-id': 'approval',
      'content-type': 'application/json',
    })
    expect(authorization).toMatch(/^bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(JSON.parse(request.body)).toEqual({ aps: { alert: { title: 'テストのアプリ', body: '承認を待っています' }, sound: 'default' }, kind: 'approval' })
  })

  it('JWT：ES256、kid は鍵の ID、iss はチームの ID。公開鍵で確かめられる', async () => {
    const { apns, requests } = sender()
    await apns.send({ provider: 'apns', token: APNS_TOKEN, sandbox: false }, MESSAGE)
    const jwt = requests[0].headers.authorization.slice('bearer '.length)
    expect(part(jwt, 0)).toEqual({ alg: 'ES256', kid: 'KEYID12345' })
    expect(part(jwt, 1)).toEqual({ iss: 'TEAMID1234', iat: NOW })
    const [head, claims, signature] = jwt.split('.')
    const raw = Buffer.from(signature, 'base64url')
    expect(raw.length).toBe(64)
    expect(verify('sha256', Buffer.from(head + '.' + claims), { key: createPublicKey(pair.privateKey), dsaEncoding: 'ieee-p1363' }, raw)).toBe(true)
  })

  it('JWT は、しばらく使い回して、40分たったら作り直す', async () => {
    const { apns, requests, advance } = sender()
    const target = { provider: 'apns' as const, token: APNS_TOKEN, sandbox: false }
    await apns.send(target, MESSAGE)
    advance(39 * 60)
    await apns.send(target, MESSAGE)
    expect(requests[1].headers.authorization).toBe(requests[0].headers.authorization)
    advance(60)
    await apns.send(target, MESSAGE)
    expect(requests[2].headers.authorization).not.toBe(requests[0].headers.authorization)
    expect(part(requests[2].headers.authorization.slice(7), 1).iat).toBe(NOW + 40 * 60)
  })

  it('試験用の環境の宛先は、試験用のサーバーへ', async () => {
    const { apns, requests } = sender()
    await apns.send({ provider: 'apns', token: APNS_TOKEN, sandbox: true }, MESSAGE)
    expect(requests[0].origin).toBe('https://api.sandbox.push.apple.com')
  })

  it('宛先が無効だと返ってきたら invalid。ほかの失敗は failed', async () => {
    const target = { provider: 'apns' as const, token: APNS_TOKEN, sandbox: false }
    expect(await sender({ status: 410, body: { reason: 'Unregistered' } }).apns.send(target, MESSAGE)).toBe('invalid')
    expect(await sender({ status: 400, body: { reason: 'BadDeviceToken' } }).apns.send(target, MESSAGE)).toBe('invalid')
    expect(await sender({ status: 400, body: { reason: 'DeviceTokenNotForTopic' } }).apns.send(target, MESSAGE)).toBe('invalid')
    expect(await sender({ status: 400, body: { reason: 'BadTopic' } }).apns.send(target, MESSAGE)).toBe('failed')
    expect(await sender({ status: 403, body: { reason: 'ExpiredProviderToken' } }).apns.send(target, MESSAGE)).toBe('failed')
    expect(await sender({ status: 503 }).apns.send(target, MESSAGE)).toBe('failed')
  })

  it('16進でない宛先は、送らずに invalid（道に、変な文字を入れさせない）', async () => {
    const { apns, requests } = sender()
    expect(await apns.send({ provider: 'apns', token: '../../3/device/x', sandbox: false }, MESSAGE)).toBe('invalid')
    expect(requests).toEqual([])
  })
})

describe('FCM', () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const account = {
    type: 'service_account',
    project_id: 'example-project',
    private_key_id: 'key-id-1',
    private_key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    client_email: 'push@example-project.iam.gserviceaccount.com',
    token_uri: 'https://attacker.example.com/token',
  }
  const config = parseFcmConfig(JSON.stringify(account))!
  const FCM_TOKEN = 'fcm-registration-token:APA91b-example_token'
  const target = { provider: 'fcm' as const, token: FCM_TOKEN, sandbox: false }

  function sender(answer: { status: number; body?: unknown } = { status: 200, body: { name: 'projects/example-project/messages/1' } }) {
    const calls: Parameters<HttpCall>[0][] = []
    let now = NOW
    const http: HttpCall = async (request) => {
      calls.push(request)
      if (request.url.includes('oauth2')) return { status: 200, body: JSON.stringify({ access_token: 'access-token-' + calls.length, expires_in: 3600, token_type: 'Bearer' }) }
      return { status: answer.status, body: JSON.stringify(answer.body ?? {}) }
    }
    return { fcm: createFcmSender(config, () => now, http), calls, advance: (seconds: number) => (now += seconds) }
  }

  it('まず、サービスアカウントの JWT を、送るための合い札に替える', async () => {
    const { fcm, calls } = sender()
    expect(await fcm.send(target, MESSAGE)).toBe('sent')
    const exchange = calls[0]
    expect(exchange.method).toBe('POST')
    // 宛先は、決まったもの（JSON に書いてある宛先は、使わない）
    expect(exchange.url).toBe('https://oauth2.googleapis.com/token')
    expect(exchange.headers).toEqual({ 'content-type': 'application/x-www-form-urlencoded' })
    const form = new URLSearchParams(exchange.body)
    expect([...form.keys()]).toEqual(['grant_type', 'assertion'])
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const jwt = form.get('assertion')!
    expect(part(jwt, 0)).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'key-id-1' })
    expect(part(jwt, 1)).toEqual({
      iss: 'push@example-project.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: NOW,
      exp: NOW + 3600,
    })
    const [head, claims, signature] = jwt.split('.')
    expect(verify('sha256', Buffer.from(head + '.' + claims), createPublicKey(pair.privateKey), Buffer.from(signature, 'base64url'))).toBe(true)
  })

  it('送る中身：宛先・ヘッダー・本文', async () => {
    const { fcm, calls } = sender()
    await fcm.send(target, MESSAGE)
    const request = calls[1]
    expect(request.method).toBe('POST')
    expect(request.url).toBe('https://fcm.googleapis.com/v1/projects/example-project/messages:send')
    expect(request.headers).toEqual({ authorization: 'Bearer access-token-1', 'content-type': 'application/json' })
    expect(JSON.parse(request.body)).toEqual({
      message: {
        token: FCM_TOKEN,
        notification: { title: 'テストのアプリ', body: '承認を待っています' },
        data: { kind: 'approval' },
        android: { priority: 'HIGH', collapse_key: 'approval' },
      },
    })
  })

  it('合い札は、切れる少し前まで使い回す', async () => {
    const { fcm, calls, advance } = sender()
    await fcm.send(target, MESSAGE)
    advance(3500)
    await fcm.send(target, MESSAGE)
    expect(calls.map((call) => call.url.includes('oauth2'))).toEqual([true, false, false])
    advance(60)
    await fcm.send(target, MESSAGE)
    expect(calls.map((call) => call.url.includes('oauth2'))).toEqual([true, false, false, true, false])
    expect(calls[4].headers.authorization).toBe('Bearer access-token-4')
  })

  it('宛先が無効だと返ってきたら invalid。ほかの失敗は failed', async () => {
    const unregistered = { error: { code: 404, status: 'NOT_FOUND', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } }
    expect(await sender({ status: 404, body: unregistered }).fcm.send(target, MESSAGE)).toBe('invalid')
    const badToken = { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token' } }
    expect(await sender({ status: 400, body: badToken }).fcm.send(target, MESSAGE)).toBe('invalid')
    expect(await sender({ status: 400, body: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid JSON payload' } } }).fcm.send(target, MESSAGE)).toBe('failed')
    expect(await sender({ status: 401, body: { error: { status: 'UNAUTHENTICATED' } } }).fcm.send(target, MESSAGE)).toBe('failed')
    expect(await sender({ status: 503 }).fcm.send(target, MESSAGE)).toBe('failed')
  })

  it('合い札が取れなければ、送らずに failed', async () => {
    const calls: string[] = []
    const fcm = createFcmSender(config, () => NOW, async (request) => {
      calls.push(request.url)
      return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }
    })
    expect(await fcm.send(target, MESSAGE)).toBe('failed')
    expect(calls).toEqual(['https://oauth2.googleapis.com/token'])
  })

  it('サービスアカウントの JSON の形が違えば、読まない', () => {
    expect(parseFcmConfig('{}')).toBeNull()
    expect(parseFcmConfig('JSON ではない')).toBeNull()
    expect(parseFcmConfig(JSON.stringify({ ...account, private_key: 123 }))).toBeNull()
    expect(config).toEqual({ project_id: 'example-project', client_email: account.client_email, private_key: account.private_key, private_key_id: 'key-id-1' })
  })
})

describe('送り先をまとめたもの', () => {
  function logger() {
    const logs: { event: string; fields?: LogFields }[] = []
    const log: Logger = { info: (event, fields) => logs.push({ event, fields }), warn: (event, fields) => logs.push({ event, fields }) }
    return { logs, log }
  }

  it('鍵が登録されていなければ、送らずに、そのことを記録するだけ（エラーにしない）', async () => {
    const { logs, log } = logger()
    const push = createPushSender({ apns: null }, log)
    expect(await push.send({ provider: 'apns', token: APNS_TOKEN, sandbox: false }, MESSAGE)).toBe('skipped')
    expect(await push.send({ provider: 'fcm', token: 'fcm-token-000001', sandbox: false }, MESSAGE)).toBe('skipped')
    expect(logs).toEqual([
      { event: 'push_skipped', fields: { provider: 'apns', reason: 'no_credentials' } },
      { event: 'push_skipped', fields: { provider: 'fcm', reason: 'no_credentials' } },
    ])
  })

  it('種類に合った送り先に渡す。送るときに失敗しても、止まらない。記録に、宛先は出ない', async () => {
    const { logs, log } = logger()
    const seen: string[] = []
    const push = createPushSender(
      {
        apns: { send: async (target) => (seen.push('apns:' + target.token), 'sent') },
        fcm: {
          send: async (target) => {
            throw new Error('つながらない ' + target.token)
          },
        },
      },
      log,
    )
    expect(await push.send({ provider: 'apns', token: APNS_TOKEN, sandbox: false }, MESSAGE)).toBe('sent')
    expect(await push.send({ provider: 'fcm', token: 'fcm-token-000001', sandbox: false }, MESSAGE)).toBe('failed')
    expect(seen).toEqual(['apns:' + APNS_TOKEN])
    expect(JSON.stringify(logs)).not.toContain('fcm-token-000001')
    expect(logs).toEqual([{ event: 'push_failed', fields: { provider: 'fcm', reason: 'Error' } }])
  })
})
