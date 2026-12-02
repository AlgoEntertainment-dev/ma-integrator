// ライセンスの記録と、その置き場所の取り決め（docs/design/cloud-api.md の 2.6）。
// 置き場所は、メモリ（memory.ts。テストと手元のサーバー）か、DynamoDB（dynamo.ts。本番）。
import type { Plan } from './token.ts'

/**
 * ライセンスの状態。
 * - active：有効
 * - past_due：支払いが遅れている（契約の期限＋3日までは使える）
 * - canceled：解約された・止められた（契約の期限までは使える）
 * - stopped：返金された（すぐに止まる）
 */
export type LicenseStatus = 'active' | 'past_due' | 'canceled' | 'stopped'

export interface LicenseRecord {
  /** 内部の ID（公開してよい。札の `lic`） */
  id: string
  /** 番号の SHA-256。支払いのあと、アプリが番号を受け取るまでは null */
  keyHash: string | null
  plan: Plan
  seats: number
  status: LicenseStatus
  /** 契約の期限（秒）。試用は、試用が終わる時刻 */
  paidUntil: number
  trial: boolean
  email: string | null
  /** 支払いの会社の名前と、そこでの ID */
  provider: string | null
  customerId: string | null
  subscriptionId: string | null
  /** 登録した端末 → 登録した時刻（秒） */
  devices: Record<string, number>
  /** 最後に反映した知らせの時刻（秒）。古い知らせが、あとから届いても、巻き戻さない */
  eventAt: number
  createdAt: number
  updatedAt: number
}

export type LicensePatch = Partial<Pick<LicenseRecord, 'plan' | 'seats' | 'status' | 'paidUntil' | 'customerId' | 'eventAt'>>

export interface LicenseStore {
  byKeyHash(keyHash: string): Promise<LicenseRecord | null>
  bySubscription(provider: string, subscriptionId: string): Promise<LicenseRecord | null>
  /** 試用のライセンスを作る。`marks`（メールアドレスや端末の SHA-256）のどれかが、もう使われていたら、作らずに false */
  createTrial(record: LicenseRecord, marks: string[]): Promise<boolean>
  /**
   * 支払いからライセンスを作る。`claim`（SHA-256）があれば、受け取りの控えも一緒に作る（`claimExpires` に消える）。
   * - exists：その契約のライセンスが、もうある
   * - claim_used：その claim の控えが、もうある
   */
  createPaid(record: LicenseRecord, claim: string | null, claimExpires: number): Promise<'ok' | 'exists' | 'claim_used'>
  update(id: string, patch: LicensePatch, now: number): Promise<void>
  /** 端末を登録する。もう登録してあれば exists、上限なら full */
  addDevice(id: string, device: string, limit: number, now: number): Promise<'added' | 'exists' | 'full'>
  removeDevice(id: string, device: string, now: number): Promise<void>
  /**
   * 受け取り。1回だけ、番号の SHA-256 を、ライセンスに付ける。
   * - pending：その claim の支払いが、まだ届いていない
   * - gone：もう受け取った
   */
  takeClaim(claim: string, keyHash: string, now: number): Promise<'ok' | 'pending' | 'gone'>
  /** 処理した知らせの ID を控える。もう控えてあれば false */
  markEvent(key: string, expires: number): Promise<boolean>
  unmarkEvent(key: string): Promise<void>
}

/** 値段（設定から。画面に出すためだけのもの。実際に請求するのは、支払いの会社の側の値段） */
export interface Price {
  amount: number
  currency: string
  interval: 'month' | 'year'
}
