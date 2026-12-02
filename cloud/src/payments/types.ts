// 支払いの会社に頼る部分の、取り決め（docs/design/cloud-api.md の 2.4）。
// ライセンスの側は、この形だけを知っている。会社を替えるときは、この形に合わせたものを、もう1つ作る。
import type { Plan } from '../license/token.ts'

export interface CheckoutRequest {
  plan: Plan
  /** 人数（dev は 1） */
  seats: number
  /** アプリが作った乱数の SHA-256（16進）。知らせで戻ってきて、ライセンスと結び付く */
  claim: string
  email: string | null
}

/** 支払いの会社からの知らせを、ライセンスの側が分かる形にしたもの */
export type PaymentEvent = {
  /** 知らせの ID（同じものを2回処理しないために控える） */
  id: string
  /** 起きた時刻（秒） */
  at: number
  /** 支払いの会社での、契約の ID */
  subscriptionId: string
} & (
  | {
      /** 契約ができた・有効になった・更新された */
      kind: 'active'
      plan: Plan | null
      seats: number
      /** 契約の期限（秒） */
      paidUntil: number
      customerId: string | null
      claim: string | null
    }
  /** 支払いが遅れている */
  | { kind: 'past_due' }
  /** 解約された・止められた */
  | { kind: 'canceled' }
  /** 返金された */
  | { kind: 'refunded' }
)

export interface PaymentProvider {
  /** 窓口の名前（/v1/webhook/<name>） */
  name: string
  /** 支払いのページを作って、その URL を返す */
  createCheckout(request: CheckoutRequest): Promise<string>
  /** 知らせの署名を確かめる。`headers` の名前は、小文字にそろえてあること */
  verifyWebhook(rawBody: string, headers: Record<string, string>, now: number): boolean
  /** 知らせを読む。ライセンスに関係のない知らせは null */
  parseWebhook(rawBody: string): PaymentEvent | null
  /** 契約の管理のページを作って、その URL を返す */
  createPortal(customerId: string, subscriptionId: string | null): Promise<string>
}

/** 外への HTTP の呼び出し。テストでは、送らずに、組み立てた中身だけを確かめる */
export type HttpCall = (request: { method: string; url: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; body: string }>

export const fetchCall: HttpCall = async (request) => {
  const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: AbortSignal.timeout(10_000) })
  return { status: response.status, body: await response.text() }
}
