// DynamoDB を使う置き場所で、共通に使うもの（本番だけ。テストからは読み込まない）。
// 表は、中継とライセンスで1つずつ。どちらも、キーは pk と sk（文字）、自動で消える時刻は ttl（秒）。
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { CounterStore } from './util.ts'

export const createDocumentClient = (): DynamoDBDocumentClient => DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } })

/** 「条件に合わなかった」という返事か（もうある・もう無い、など） */
export const isConditionFailed = (error: unknown): boolean => error instanceof Error && error.name === 'ConditionalCheckFailedException'

/** まとめて書く（トランザクション）ときに、何番目が、条件に合わなかったか。それ以外の失敗なら null */
export function failedConditions(error: unknown): boolean[] | null {
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') return null
  const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []
  const failed = reasons.map((reason) => reason.Code === 'ConditionalCheckFailed')
  return failed.some(Boolean) ? failed : null
}

/** 回数の数え。pk は「R#相手#窓」。数分で、自動で消える */
export function createDynamoCounters(doc: DynamoDBDocumentClient, table: string): CounterStore {
  const key = (name: string, window: number) => ({ pk: 'R#' + name + '#' + window, sk: 'R' })
  return {
    async add(name, window, expires) {
      const result = await doc.send(
        new UpdateCommand({
          TableName: table,
          Key: key(name, window),
          UpdateExpression: 'ADD #n :one SET #ttl = :ttl',
          ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':one': 1, ':ttl': expires },
          ReturnValues: 'UPDATED_NEW',
        }),
      )
      return Number(result.Attributes?.n ?? 1)
    },
    async get(name, window) {
      const result = await doc.send(new GetCommand({ TableName: table, Key: key(name, window) }))
      return Number(result.Item?.n ?? 0)
    },
  }
}
