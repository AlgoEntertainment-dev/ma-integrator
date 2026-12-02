// 中継の Lambda の入口（API Gateway の WebSocket API）。$connect・$disconnect・$default の3つを、1つで受ける。
// ここでするのは、設定を読んで、中身（relay/relay.ts）につなぐことだけ。
//
// 環境変数：
//   TABLE_NAME            DynamoDB の表の名前
//   APP_DISPLAY_NAME      通知の題名（app.config.json の displayName）
//   PARAM_PREFIX          SSM のパラメーターの名前の頭（例：/multiaichat/cloud）
//   APNS_BUNDLE_ID        スマホ版のアプリの識別子（SSM に登録が無いときに使う）
//   REQUIRE_LICENSE       'true' なら、ライセンスの札が無いエンジンを断る
//   LICENSE_KMS_KEY_ID    ライセンスの署名の鍵（公開鍵を読むだけ）
//   LICENSE_PUBLIC_KEYS   追加の公開鍵（JSON。kid → 公開鍵の base64）。鍵を替えるときに、前の鍵を入れる
//   MANAGEMENT_ENDPOINT   独自のドメインを使うときだけ、相手に送るための宛先を指定する
import { ApiGatewayManagementApiClient, DeleteConnectionCommand, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi'
import { createKmsSigner, type PublicKeys } from '../license/token.ts'
import { createApnsSender } from '../push/apns.ts'
import { createFcmSender, parseFcmConfig } from '../push/fcm.ts'
import { createPushSender } from '../push/sender.ts'
import type { PushSender } from '../push/types.ts'
import { createDynamoRelayStores } from '../relay/dynamo.ts'
import { createRelay } from '../relay/relay.ts'
import type { Sender } from '../relay/types.ts'
import { createDocumentClient } from '../shared/dynamo.ts'
import { consoleLogger, errorCode, parseObject, systemClock } from '../shared/util.ts'
import { env, kmsKey, readParameters, remember } from './aws.ts'

interface WebSocketEvent {
  requestContext: { routeKey: string; connectionId: string; domainName: string; stage: string; identity?: { sourceIp?: string } }
  body?: string | null
  isBase64Encoded?: boolean
}

const logger = consoleLogger
const stores = createDynamoRelayStores(createDocumentClient(), env('TABLE_NAME'), systemClock)

const isGone = (error: unknown): boolean => error instanceof Error && (error.name === 'GoneException' || (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 410)

const clients = new Map<string, ApiGatewayManagementApiClient>()

function senderFor(endpoint: string): Sender {
  const client = clients.get(endpoint) ?? new ApiGatewayManagementApiClient({ endpoint })
  clients.set(endpoint, client)
  return {
    async send(connectionId, message) {
      try {
        await client.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: JSON.stringify(message) }))
        return true
      } catch (error) {
        if (isGone(error)) return false
        throw error
      }
    },
    async close(connectionId) {
      try {
        await client.send(new DeleteConnectionCommand({ ConnectionId: connectionId }))
      } catch (error) {
        if (!isGone(error)) throw error
      }
    },
  }
}

/** 通知の鍵を、SSM から読む。登録されていなければ、その送り先は「無し」（通知は送らずに、記録するだけ） */
const loadPush = remember(async (): Promise<PushSender> => {
  const prefix = env('PARAM_PREFIX')
  const names = { key: prefix + '/apns/key', keyId: prefix + '/apns/key-id', teamId: prefix + '/apns/team-id', bundleId: prefix + '/apns/bundle-id', fcm: prefix + '/fcm/service-account' }
  const values = await readParameters(Object.values(names))
  let apns: PushSender | null = null
  let fcm: PushSender | null = null
  const bundleId = values[names.bundleId] || env('APNS_BUNDLE_ID')
  try {
    if (values[names.key] && values[names.keyId] && values[names.teamId] && bundleId) {
      apns = createApnsSender({ key: values[names.key], keyId: values[names.keyId], teamId: values[names.teamId], bundleId }, systemClock)
    }
  } catch (error) {
    logger.warn('push_settings_invalid', { provider: 'apns', reason: errorCode(error) })
  }
  try {
    const account = values[names.fcm] ? parseFcmConfig(values[names.fcm]) : null
    if (values[names.fcm] && !account) logger.warn('push_settings_invalid', { provider: 'fcm', reason: 'bad_json' })
    if (account) fcm = createFcmSender(account, systemClock)
  } catch (error) {
    logger.warn('push_settings_invalid', { provider: 'fcm', reason: errorCode(error) })
  }
  return createPushSender({ apns, fcm }, logger)
})

/** ライセンスの札を確かめるための公開鍵（秘密ではない）。Lambda が、同じ入れ物で動いているあいだ、覚えておく */
const loadLicenseKeys = remember(async (): Promise<PublicKeys> => {
  const keys: PublicKeys = {}
  for (const [kid, key] of Object.entries(parseObject(env('LICENSE_PUBLIC_KEYS') || '{}') ?? {})) if (typeof key === 'string') keys[kid] = key
  if (env('LICENSE_KMS_KEY_ID')) {
    const { kid, publicKey } = await createKmsSigner(kmsKey(env('LICENSE_KMS_KEY_ID')))
    keys[kid] = publicKey
  }
  return keys
}, 3600)

export async function handler(event: WebSocketEvent): Promise<{ statusCode: number }> {
  const { routeKey, connectionId, domainName, stage } = event.requestContext
  const requireLicense = env('REQUIRE_LICENSE') === 'true'
  const relay = createRelay({
    stores,
    sender: senderFor(env('MANAGEMENT_ENDPOINT') || 'https://' + domainName + '/' + stage),
    // 通知の鍵は、通知を送るときにだけ読む
    push: { send: async (target, message) => (await loadPush()).send(target, message) },
    clock: systemClock,
    logger,
    config: {
      appName: env('APP_DISPLAY_NAME'),
      requireLicense,
      // 公開鍵が読めないとき：ライセンスが要る設定なら、受け付けない（エラーにする）。要らない設定なら、札を見ないだけ
      licenseKeys: routeKey === '$default' ? await loadLicenseKeys().catch((error) => (requireLicense ? Promise.reject(error) : {})) : {},
    },
  })
  if (routeKey === '$connect') await relay.connect(connectionId)
  else if (routeKey === '$disconnect') await relay.disconnect(connectionId)
  else {
    const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '')
    await relay.message(connectionId, event.requestContext.identity?.sourceIp ?? 'unknown', body)
  }
  return { statusCode: 200 }
}
