// DynamoDB の、ライセンスの置き場所（本番だけ。テストからは読み込まない）。
// 1つの表に、種類ごとに、キーを分けて置く：
//   ライセンス          pk = L#<内部の ID>                sk = L    消さない
//   番号 → ライセンス   pk = K#<番号の SHA-256>           sk = K    消さない（番号そのものは、置かない）
//   契約 → ライセンス   pk = S#<会社>#<契約の ID>         sk = S    消さない
//   受け取りの控え      pk = C#<claim の SHA-256>         sk = C    30日で、消える（中身は、ライセンスの内部の ID だけ）
//   試用のしるし        pk = T#<メールや端末の SHA-256>   sk = T    消さない
//   処理した知らせ      pk = W#<会社>:<知らせの ID>       sk = W    7日で、消える
//   回数の数え          pk = R#<相手>#<窓>                sk = R    数分で、消える
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { failedConditions, isConditionFailed } from '../shared/dynamo.ts'
import type { LicensePatch, LicenseRecord, LicenseStore } from './types.ts'

type Item = Record<string, unknown>

export function createDynamoLicenseStore(doc: DynamoDBDocumentClient, table: string): LicenseStore {
  const licenseKey = (id: string) => ({ pk: 'L#' + id, sk: 'L' })
  const hashKey = (keyHash: string) => ({ pk: 'K#' + keyHash, sk: 'K' })
  const subscriptionKey = (provider: string, subscriptionId: string) => ({ pk: 'S#' + provider + '#' + subscriptionId, sk: 'S' })
  const claimKey = (claim: string) => ({ pk: 'C#' + claim, sk: 'C' })
  const NEW = 'attribute_not_exists(pk)'

  const get = async (key: Item): Promise<Item | null> => (await doc.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }))).Item ?? null

  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
  const toRecord = (item: Item): LicenseRecord => ({
    id: String(item.id),
    keyHash: text(item.keyHash),
    plan: item.plan === 'team' ? 'team' : 'dev',
    seats: Number(item.seats),
    status: item.status === 'past_due' || item.status === 'canceled' || item.status === 'stopped' ? item.status : 'active',
    paidUntil: Number(item.paidUntil),
    trial: item.trial === true,
    email: text(item.email),
    provider: text(item.provider),
    customerId: text(item.customerId),
    subscriptionId: text(item.subscriptionId),
    devices: Object.fromEntries(Object.entries((item.devices ?? {}) as Record<string, unknown>).map(([device, at]) => [device, Number(at)])),
    eventAt: Number(item.eventAt ?? 0),
    createdAt: Number(item.createdAt),
    updatedAt: Number(item.updatedAt),
  })

  /** 指す先（番号・契約）から、ライセンスを読む */
  async function follow(pointer: Item): Promise<LicenseRecord | null> {
    const id = text((await get(pointer))?.id)
    const item = id ? await get(licenseKey(id)) : null
    return item ? toRecord(item) : null
  }

  const put = (item: Item, condition = NEW) => ({ Put: { TableName: table, Item: item, ConditionExpression: condition } })

  return {
    byKeyHash: (keyHash) => follow(hashKey(keyHash)),
    bySubscription: (provider, subscriptionId) => follow(subscriptionKey(provider, subscriptionId)),

    async createTrial(record, marks) {
      try {
        await doc.send(
          new TransactWriteCommand({
            TransactItems: [
              put({ ...licenseKey(record.id), ...record }),
              put({ ...hashKey(record.keyHash!), id: record.id }),
              // 試用のしるし。どれかが、もうあれば、全部やめる
              ...marks.map((mark) => put({ pk: 'T#' + mark, sk: 'T', at: record.createdAt })),
            ],
          }),
        )
        return true
      } catch (error) {
        if (failedConditions(error)) return false
        throw error
      }
    },

    async createPaid(record, claim, claimExpires) {
      const items = [put({ ...licenseKey(record.id), ...record }), put({ ...subscriptionKey(record.provider!, record.subscriptionId!), id: record.id })]
      if (claim) items.push(put({ ...claimKey(claim), id: record.id, taken: false, ttl: claimExpires }))
      try {
        await doc.send(new TransactWriteCommand({ TransactItems: items }))
        return 'ok'
      } catch (error) {
        const failed = failedConditions(error)
        if (!failed) throw error
        return failed[1] ? 'exists' : 'claim_used'
      }
    },

    async update(id, patch: LicensePatch, now) {
      const fields: Record<string, unknown> = { ...patch, updatedAt: now }
      const names = Object.keys(fields).filter((name) => fields[name] !== undefined)
      await doc.send(
        new UpdateCommand({
          TableName: table,
          Key: licenseKey(id),
          UpdateExpression: 'SET ' + names.map((name) => '#' + name + ' = :' + name).join(', '),
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeNames: Object.fromEntries(names.map((name) => ['#' + name, name])),
          ExpressionAttributeValues: Object.fromEntries(names.map((name) => [':' + name, fields[name]])),
        }),
      )
    },

    async addDevice(id, device, limit, now) {
      try {
        await doc.send(
          new UpdateCommand({
            TableName: table,
            Key: licenseKey(id),
            UpdateExpression: 'SET devices.#device = :now, updatedAt = :now',
            // まだ登録していない、かつ、上限より少ないときだけ（同時に登録しても、上限を超えない）
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(devices.#device) AND size(devices) < :limit',
            ExpressionAttributeNames: { '#device': device },
            ExpressionAttributeValues: { ':now': now, ':limit': limit },
          }),
        )
        return 'added'
      } catch (error) {
        if (!isConditionFailed(error)) throw error
      }
      const item = await get(licenseKey(id))
      return item && Object.hasOwn((item.devices ?? {}) as object, device) ? 'exists' : 'full'
    },

    async removeDevice(id, device, now) {
      try {
        await doc.send(
          new UpdateCommand({
            TableName: table,
            Key: licenseKey(id),
            UpdateExpression: 'REMOVE devices.#device SET updatedAt = :now',
            ConditionExpression: 'attribute_exists(devices.#device)',
            ExpressionAttributeNames: { '#device': device },
            ExpressionAttributeValues: { ':now': now },
          }),
        )
      } catch (error) {
        if (!isConditionFailed(error)) throw error
      }
    },

    async takeClaim(claim, keyHash, now) {
      const entry = await get(claimKey(claim))
      const id = text(entry?.id)
      if (!entry || !id) return 'pending'
      if (entry.taken === true) return 'gone'
      try {
        await doc.send(
          new TransactWriteCommand({
            TransactItems: [
              // 1回だけ。同時に2つ来ても、通るのは片方だけ
              { Update: { TableName: table, Key: claimKey(claim), UpdateExpression: 'SET taken = :yes', ConditionExpression: 'taken = :no', ExpressionAttributeValues: { ':yes': true, ':no': false } } },
              { Update: { TableName: table, Key: licenseKey(id), UpdateExpression: 'SET keyHash = :hash, updatedAt = :now', ConditionExpression: 'attribute_exists(pk)', ExpressionAttributeValues: { ':hash': keyHash, ':now': now } } },
              put({ ...hashKey(keyHash), id }),
            ],
          }),
        )
        return 'ok'
      } catch (error) {
        if (failedConditions(error)) return 'gone'
        throw error
      }
    },

    async markEvent(key, expires) {
      try {
        await doc.send(new PutCommand({ TableName: table, Item: { pk: 'W#' + key, sk: 'W', ttl: expires }, ConditionExpression: NEW }))
        return true
      } catch (error) {
        if (isConditionFailed(error)) return false
        throw error
      }
    },

    async unmarkEvent(key) {
      await doc.send(new DeleteCommand({ TableName: table, Key: { pk: 'W#' + key, sk: 'W' } }))
    },
  }
}
