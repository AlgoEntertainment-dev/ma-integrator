// DynamoDB の、中継の置き場所（本番だけ。テストからは読み込まない）。
// 1つの表に、種類ごとに、キーを分けて置く：
//   エンジン      pk = E#<engineId>      sk = E               90日つないでこなければ、消える
//   端末の接続    pk = E#<engineId>      sk = S#<sid>         2時間半で、消える
//   通知の宛先    pk = E#<engineId>      sk = P#<deviceId>    180日使われなければ、消える
//   接続          pk = C#<接続の ID>     sk = C               2時間半で、消える
//   回数の数え    pk = R#<相手>#<窓>     sk = R               数分で、消える
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { PushTarget } from '../push/types.ts'
import { createDynamoCounters, isConditionFailed } from '../shared/dynamo.ts'
import { CONNECTION_LIFE, ENGINE_LIFE, PUSH_TARGET_LIFE, type ConnectionRecord, type DeviceSession, type EngineRecord, type RelayStores } from './types.ts'

type Item = Record<string, unknown>

export function createDynamoRelayStores(doc: DynamoDBDocumentClient, table: string, clock: () => number): RelayStores {
  const engineKey = (engineId: string) => ({ pk: 'E#' + engineId, sk: 'E' })
  const sessionKey = (engineId: string, sid: string) => ({ pk: 'E#' + engineId, sk: 'S#' + sid })
  const pushKey = (engineId: string, deviceId: string) => ({ pk: 'E#' + engineId, sk: 'P#' + deviceId })
  const connectionKey = (connectionId: string) => ({ pk: 'C#' + connectionId, sk: 'C' })

  const get = async (key: Item): Promise<Item | null> => (await doc.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }))).Item ?? null
  const remove = async (key: Item): Promise<void> => void (await doc.send(new DeleteCommand({ TableName: table, Key: key })))

  const toEngine = (item: Item): EngineRecord => ({
    engineId: String(item.engineId),
    secretHash: String(item.secretHash),
    licenseId: typeof item.licenseId === 'string' ? item.licenseId : null,
    connectionId: typeof item.connectionId === 'string' ? item.connectionId : null,
    devices: Array.isArray(item.devices) ? item.devices.map(String) : [],
    pairing: item.pairing === true,
  })
  const toSession = (item: Item): DeviceSession => ({ sid: String(item.sid), connectionId: String(item.connectionId), deviceId: String(item.deviceId) })

  /** そのエンジンの、端末の接続（期限を過ぎたものは、数えない） */
  async function sessionsOf(engineId: string): Promise<DeviceSession[]> {
    const result = await doc.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :head)',
        FilterExpression: '#ttl > :now',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':pk': 'E#' + engineId, ':head': 'S#', ':now': clock() },
        ConsistentRead: true,
      }),
    )
    return (result.Items ?? []).map(toSession)
  }

  return {
    engines: {
      async get(engineId) {
        const item = await get(engineKey(engineId))
        return item ? toEngine(item) : null
      },

      async claim(engineId, secretHash, now) {
        const item = { ...engineKey(engineId), engineId, secretHash, devices: [], pairing: false, ttl: now + ENGINE_LIFE }
        try {
          // 初めて見るエンジンのときだけ、書ける（もうあれば、上書きしない）
          await doc.send(new PutCommand({ TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }))
          return toEngine(item)
        } catch (error) {
          if (!isConditionFailed(error)) throw error
        }
        const existing = await get(engineKey(engineId))
        if (!existing) throw new Error('engine_vanished')
        return toEngine(existing)
      },

      async attach(engineId, hello, now) {
        const result = await doc.send(
          new UpdateCommand({
            TableName: table,
            Key: engineKey(engineId),
            UpdateExpression: 'SET connectionId = :connection, devices = :devices, pairing = :pairing, licenseId = :license, #ttl = :ttl',
            ConditionExpression: 'attribute_exists(pk)',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ExpressionAttributeValues: { ':connection': hello.connectionId, ':devices': hello.devices, ':pairing': hello.pairing, ':license': hello.licenseId, ':ttl': now + ENGINE_LIFE },
            ReturnValues: 'UPDATED_OLD',
          }),
        )
        const previous = result.Attributes?.connectionId
        return typeof previous === 'string' ? previous : null
      },

      async allow(engineId, devices, pairing) {
        await doc.send(
          new UpdateCommand({
            TableName: table,
            Key: engineKey(engineId),
            UpdateExpression: 'SET devices = :devices, pairing = :pairing',
            ConditionExpression: 'attribute_exists(pk)',
            ExpressionAttributeValues: { ':devices': devices, ':pairing': pairing },
          }),
        )
      },

      async detach(engineId, connectionId) {
        try {
          await doc.send(
            new UpdateCommand({
              TableName: table,
              Key: engineKey(engineId),
              UpdateExpression: 'REMOVE connectionId',
              // いまの接続が、それのときだけ（つなぎ直したあとの、新しい接続を外さない）
              ConditionExpression: 'connectionId = :connection',
              ExpressionAttributeValues: { ':connection': connectionId },
            }),
          )
          return true
        } catch (error) {
          if (isConditionFailed(error)) return false
          throw error
        }
      },
    },

    connections: {
      async get(connectionId) {
        const item = await get(connectionKey(connectionId))
        if (!item) return null
        const text = (value: unknown) => (typeof value === 'string' ? value : null)
        return { connectionId, role: item.role === 'engine' ? 'engine' : 'device', engineId: String(item.engineId), deviceId: text(item.deviceId), sid: text(item.sid), peer: text(item.peer) }
      },
      async put(record: ConnectionRecord, now) {
        await doc.send(new PutCommand({ TableName: table, Item: { ...connectionKey(record.connectionId), ...record, ttl: now + CONNECTION_LIFE } }))
      },
      remove: (connectionId) => remove(connectionKey(connectionId)),
    },

    sessions: {
      async add(engineId, session, max, now) {
        // 先に足して、数え直す。上限を超えていたら、足したものを取り消す（同時につないできても、上限を超えたままにならない）
        await doc.send(new PutCommand({ TableName: table, Item: { ...sessionKey(engineId, session.sid), ...session, ttl: now + CONNECTION_LIFE } }))
        if ((await sessionsOf(engineId)).length <= max) return true
        await remove(sessionKey(engineId, session.sid))
        return false
      },
      async get(engineId, sid) {
        const item = await get(sessionKey(engineId, sid))
        return item ? toSession(item) : null
      },
      list: sessionsOf,
      remove: (engineId, sid) => remove(sessionKey(engineId, sid)),
    },

    pushTargets: {
      async get(engineId, deviceId) {
        const item = await get(pushKey(engineId, deviceId))
        if (!item || (item.provider !== 'apns' && item.provider !== 'fcm') || typeof item.token !== 'string') return null
        return { provider: item.provider, token: item.token, sandbox: item.sandbox === true }
      },
      async put(engineId, deviceId, target: PushTarget, now) {
        await doc.send(new PutCommand({ TableName: table, Item: { ...pushKey(engineId, deviceId), ...target, ttl: now + PUSH_TARGET_LIFE } }))
      },
      remove: (engineId, deviceId) => remove(pushKey(engineId, deviceId)),
    },

    counters: createDynamoCounters(doc, table),
  }
}
