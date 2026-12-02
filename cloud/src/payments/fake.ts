// 疑似の支払い（手元のサーバーと、テスト用）。お金は動かない。本番の Lambda には、つながない。
// 「支払いのページ」は、手元のサーバーの中のページ。そこで「支払う」と、署名つきの知らせが、ライセンスの窓口に届く。
// 知らせの署名の形は、Paddle と同じ（ヘッダーの名前だけが fake-signature）。
import { randomBytes } from 'node:crypto'
import type { Plan } from '../license/token.ts'
import { DAY, parseObject, type Clock } from '../shared/util.ts'
import { signatureHeader, verifySignature } from './signature.ts'
import type { CheckoutRequest, PaymentEvent, PaymentProvider } from './types.ts'

export interface FakeOptions {
  /** 手元のサーバーの宛先（例：http://127.0.0.1:8787） */
  baseUrl: string
  /** 知らせに署名するための秘密（その場で作ったもの） */
  secret: string
  clock: Clock
}

/** 署名つきの知らせ。これを、そのまま /v1/webhook/fake に渡す */
export interface SignedWebhook {
  body: string
  headers: Record<string, string>
}

export interface FakePayments extends PaymentProvider {
  /** 支払いを済ませる。知らせを返す（申し込みが無ければ null） */
  pay(checkoutId: string): SignedWebhook | null
  /** 契約の、その後の知らせを作る（更新・支払いの遅れ・解約・返金） */
  notify(kind: 'renewed' | 'past_due' | 'canceled' | 'refunded', subscriptionId: string): SignedWebhook | null
  /** まだ支払っていない申し込み（ページに出すため） */
  pending(checkoutId: string): CheckoutRequest | null
}

interface FakeSubscription {
  plan: Plan
  seats: number
  paidUntil: number
}

const PERIOD = 30 * DAY

export function createFakePayments(options: FakeOptions): FakePayments {
  const checkouts = new Map<string, CheckoutRequest>()
  const subscriptions = new Map<string, FakeSubscription>()
  const newId = (head: string) => head + randomBytes(8).toString('hex')

  function signed(event: Record<string, unknown>): SignedWebhook {
    const now = options.clock()
    const body = JSON.stringify({ id: newId('fevt_'), at: now, ...event })
    return { body, headers: { 'fake-signature': signatureHeader(options.secret, now, body) } }
  }

  return {
    name: 'fake',

    async createCheckout(request) {
      const id = newId('fchk_')
      checkouts.set(id, request)
      return options.baseUrl + '/fake/pay/' + id
    },

    pending: (checkoutId) => checkouts.get(checkoutId) ?? null,

    pay(checkoutId) {
      const request = checkouts.get(checkoutId)
      if (!request) return null
      checkouts.delete(checkoutId)
      const subscription = newId('fsub_')
      const state = { plan: request.plan, seats: request.seats, paidUntil: options.clock() + PERIOD }
      subscriptions.set(subscription, state)
      return signed({ type: 'active', subscription, customer: newId('fcus_'), claim: request.claim, ...state })
    },

    notify(kind, subscription) {
      const state = subscriptions.get(subscription)
      if (!state) return null
      if (kind === 'renewed') {
        state.paidUntil += PERIOD
        return signed({ type: 'active', subscription, ...state })
      }
      return signed({ type: kind, subscription })
    },

    verifyWebhook: (rawBody, headers, now) => verifySignature(options.secret, headers['fake-signature'], rawBody, now),

    parseWebhook(rawBody): PaymentEvent | null {
      const event = parseObject(rawBody)
      if (!event || typeof event.id !== 'string' || typeof event.at !== 'number' || typeof event.subscription !== 'string') return null
      const head = { id: event.id, at: event.at, subscriptionId: event.subscription }
      if (event.type === 'past_due' || event.type === 'canceled' || event.type === 'refunded') return { ...head, kind: event.type }
      if (event.type !== 'active' || typeof event.paidUntil !== 'number') return null
      return {
        ...head,
        kind: 'active',
        plan: event.plan === 'dev' || event.plan === 'team' ? event.plan : null,
        seats: typeof event.seats === 'number' ? event.seats : 1,
        paidUntil: event.paidUntil,
        customerId: typeof event.customer === 'string' ? event.customer : null,
        claim: typeof event.claim === 'string' ? event.claim : null,
      }
    },

    async createPortal(_customerId, subscriptionId) {
      return options.baseUrl + '/fake/portal/' + (subscriptionId ?? '')
    },
  }
}
