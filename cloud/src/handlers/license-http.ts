// ライセンスの Lambda の入口（API Gateway の HTTP API）。
// ここでするのは、設定を読んで、中身（license/http.ts・license/service.ts）につなぐことだけ。
// 疑似の支払い（fake）は、ここには、つながない（本番では /v1/webhook/fake は 404）。
//
// 環境変数：
//   TABLE_NAME            DynamoDB の表の名前
//   LICENSE_KMS_KEY_ID    署名の鍵（KMS）
//   PARAM_PREFIX          SSM のパラメーターの名前の頭（例：/multiaichat/cloud）
//   PADDLE_ENVIRONMENT    sandbox（試験用）か live（本番）
//   PLAN_PRICES           画面に出す値段（JSON。例：{"dev":{"amount":1200,"currency":"JPY","interval":"month"},"team":null}）
import { handleLicenseHttp } from '../license/http.ts'
import { createDynamoLicenseStore } from '../license/dynamo.ts'
import { createLicenseService } from '../license/service.ts'
import { createKmsSigner, type Plan } from '../license/token.ts'
import type { Price } from '../license/types.ts'
import { createPaddle } from '../payments/paddle.ts'
import type { PaymentProvider } from '../payments/types.ts'
import { createDocumentClient, createDynamoCounters } from '../shared/dynamo.ts'
import { consoleLogger, parseObject, systemClock } from '../shared/util.ts'
import { env, kmsKey, readParameters, remember } from './aws.ts'

interface HttpEvent {
  rawPath: string
  headers?: Record<string, string | undefined>
  body?: string | null
  isBase64Encoded?: boolean
  requestContext: { http: { method: string; sourceIp: string } }
}

const logger = consoleLogger
const doc = createDocumentClient()
const store = createDynamoLicenseStore(doc, env('TABLE_NAME'))
const counters = createDynamoCounters(doc, env('TABLE_NAME'))

// 署名の鍵の、公開鍵と名前（kid）。鍵は替わらないので、ずっと覚えておく
const loadSigner = remember(() => createKmsSigner(kmsKey(env('LICENSE_KMS_KEY_ID'))), Infinity)

function readPrices(): Record<Plan, Price | null> {
  const prices = parseObject(env('PLAN_PRICES') || '{}') ?? {}
  const price = (value: unknown): Price | null => {
    const entry = value as Partial<Price> | null
    const ok = entry && typeof entry === 'object' && typeof entry.amount === 'number' && typeof entry.currency === 'string' && (entry.interval === 'month' || entry.interval === 'year')
    return ok ? { amount: entry.amount!, currency: entry.currency!, interval: entry.interval! } : null
  }
  return { dev: price(prices.dev), team: price(prices.team) }
}

/** Paddle の設定を、SSM から読む。そろっていなければ、申し込みの窓口は unavailable（503）を返す */
const loadService = remember(async () => {
  const environment = env('PADDLE_ENVIRONMENT') === 'live' ? 'live' : 'sandbox'
  const head = env('PARAM_PREFIX') + '/paddle/' + environment
  const names = { apiKey: head + '/api-key', webhookSecret: head + '/webhook-secret', dev: head + '/price-dev', team: head + '/price-team' }
  const values = await readParameters(Object.values(names))
  const payments: Record<string, PaymentProvider> = {}
  if (values[names.apiKey] && values[names.webhookSecret] && values[names.dev] && values[names.team]) {
    payments.paddle = createPaddle({ environment, apiKey: values[names.apiKey], webhookSecret: values[names.webhookSecret], prices: { dev: values[names.dev], team: values[names.team] } })
  } else {
    logger.info('payments_not_configured', { provider: 'paddle', environment })
  }
  const { signer } = await loadSigner()
  return createLicenseService({ store, signer, payments, checkoutWith: payments.paddle ? 'paddle' : null, prices: readPrices(), clock: systemClock, logger })
})

export async function handler(event: HttpEvent): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(event.headers ?? {})) if (typeof value === 'string') headers[name.toLowerCase()] = value
  // 知らせの署名は、届いた本文そのままに対して確かめるので、形を変えずに渡す
  const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '')
  let reply
  try {
    reply = await handleLicenseHttp({ service: await loadService(), counters, clock: systemClock, logger }, { method: event.requestContext.http.method, path: event.rawPath, headers, body, ip: event.requestContext.http.sourceIp })
  } catch (error) {
    logger.warn('internal_error', { route: 'setup', reason: error instanceof Error ? error.name : 'unknown' })
    reply = { status: 500, body: { error: 'internal' } }
  }
  return { statusCode: reply.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, body: JSON.stringify(reply.body) }
}
