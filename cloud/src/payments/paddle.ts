// Paddle Billing（売り手の代わりに、税の手続きをする会社）。
// - 支払いのページ：POST /transactions の返事の checkout.url
// - 知らせの署名：ヘッダー Paddle-Signature（signature.ts）
// - 契約の管理のページ：POST /customers/{id}/portal-sessions
// 試験用（sandbox）と本番（live）で、宛先が違う。鍵と値段の ID も、別々のもの。
// 値（API キー、知らせの秘密）は、ここには書かない。動かすときに、設定から渡す。
import type { Plan } from '../license/token.ts'
import { CodedError, parseObject } from '../shared/util.ts'
import { verifySignature } from './signature.ts'
import { fetchCall, type CheckoutRequest, type HttpCall, type PaymentEvent, type PaymentProvider } from './types.ts'

export interface PaddleConfig {
  environment: 'sandbox' | 'live'
  apiKey: string
  /** 知らせの宛先（Notification destination）ごとの秘密 */
  webhookSecret: string
  /** プランごとの、値段の ID（pri_...） */
  prices: Record<Plan, string>
}

export const PADDLE_BASE = { sandbox: 'https://sandbox-api.paddle.com', live: 'https://api.paddle.com' } as const

const asObject = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {})
const asText = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null)
const asTime = (value: unknown): number | null => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

export function createPaddle(config: PaddleConfig, http: HttpCall = fetchCall): PaymentProvider {
  const base = PADDLE_BASE[config.environment]
  const headers = { authorization: 'Bearer ' + config.apiKey, 'content-type': 'application/json' }

  async function call(path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await http({ method: 'POST', url: base + path, headers, body: JSON.stringify(body) })
    // 返事の中身は、エラーの文に入れない（記録に、余計なものを出さないため）
    if (response.status < 200 || response.status >= 300) throw new CodedError('paddle_http_' + response.status)
    return asObject(parseObject(response.body)?.data)
  }

  return {
    name: 'paddle',

    async createCheckout(request: CheckoutRequest): Promise<string> {
      const data = await call('/transactions', {
        items: [{ price_id: config.prices[request.plan], quantity: request.seats }],
        collection_mode: 'automatic',
        // 契約と、その後の支払いに引き継がれる。知らせで、これを読んで、ライセンスを作る
        custom_data: { claim: request.claim, plan: request.plan, seats: request.seats },
      })
      const url = asObject(data.checkout).url
      if (typeof url !== 'string' || !url.startsWith('https://')) throw new CodedError('paddle_no_checkout_url')
      return url
    },

    verifyWebhook: (rawBody, requestHeaders, now) => verifySignature(config.webhookSecret, requestHeaders['paddle-signature'], rawBody, now),

    parseWebhook(rawBody: string): PaymentEvent | null {
      const event = parseObject(rawBody)
      const id = asText(event?.event_id)
      const type = asText(event?.event_type)
      const at = asTime(event?.occurred_at)
      if (!event || !id || !type || at === null) return null
      const data = asObject(event.data)

      if (type.startsWith('subscription.')) {
        const subscriptionId = asText(data.id)
        if (!subscriptionId) return null
        const status = data.status
        if (status === 'past_due') return { id, at, subscriptionId, kind: 'past_due' }
        if (status === 'canceled' || status === 'paused') return { id, at, subscriptionId, kind: 'canceled' }
        if (status !== 'active' && status !== 'trialing') return null
        const period = asObject(data.current_billing_period)
        const paidUntil = asTime(period.ends_at) ?? asTime(data.next_billed_at)
        if (paidUntil === null) return null
        const item = asObject(Array.isArray(data.items) ? data.items[0] : null)
        const priceId = asObject(item.price).id
        const custom = asObject(data.custom_data)
        // プランは、値段の ID から決める（申し込みに付けたデータより、確か）。分からないときだけ、付けたデータを見る
        const plan: Plan | null = priceId === config.prices.dev ? 'dev' : priceId === config.prices.team ? 'team' : custom.plan === 'dev' || custom.plan === 'team' ? custom.plan : null
        const quantity = typeof item.quantity === 'number' && Number.isInteger(item.quantity) ? item.quantity : 1
        const claim = typeof custom.claim === 'string' && /^[0-9a-f]{64}$/.test(custom.claim) ? custom.claim : null
        return {
          id,
          at,
          subscriptionId,
          kind: 'active',
          plan,
          seats: plan === 'team' ? Math.min(Math.max(quantity, 1), 500) : 1,
          paidUntil,
          customerId: asText(data.customer_id),
          claim,
        }
      }

      if (type === 'adjustment.created' || type === 'adjustment.updated') {
        // 返金（と、カード会社による取り消し）。承認されたものだけ。一部だけの返金では、止めない
        const subscriptionId = asText(data.subscription_id)
        const refund = (data.action === 'refund' || data.action === 'chargeback') && data.status === 'approved' && data.type !== 'partial'
        return refund && subscriptionId ? { id, at, subscriptionId, kind: 'refunded' } : null
      }

      return null
    },

    async createPortal(customerId: string, subscriptionId: string | null): Promise<string> {
      if (!/^ctm_[a-z0-9]+$/.test(customerId)) throw new CodedError('paddle_bad_customer')
      const data = await call('/customers/' + customerId + '/portal-sessions', subscriptionId ? { subscription_ids: [subscriptionId] } : {})
      const url = asObject(asObject(data.urls).general).overview
      if (typeof url !== 'string' || !url.startsWith('https://')) throw new CodedError('paddle_no_portal_url')
      return url
    },
  }
}
