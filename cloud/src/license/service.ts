// ライセンスの窓口の中身（docs/design/cloud-api.md の 2）。
// ここは、決まりだけ。保存・署名・支払い・時刻は、外から渡す（AWS の SDK は、ここでは使わない）。
// 記録（ログ）に出すのは、ライセンスの内部の ID と、エラーの種類だけ。番号・メールアドレス・端末の識別子は、出さない。
import type { PaymentEvent, PaymentProvider } from '../payments/types.ts'
import { DAY, errorCode, sha256Hex, type Clock, type Logger } from '../shared/util.ts'
import { licenseKeyHash, newLicenseId, newLicenseKey, normalizeLicenseKey, type RandomBytes } from './key.ts'
import { buildToken, GRACE, type Plan, type Signer } from './token.ts'
import type { LicenseRecord, LicenseStore, Price } from './types.ts'

export const TRIAL_DAYS = 14
export const TRIAL_DEVICES = 2
export const DEVICES_PER_SEAT = 5
export const MAX_SEATS = 500
/** 受け取りの控えを、置いておく長さ（中身は、ライセンスの内部の ID だけ。番号は、入っていない） */
export const CLAIM_LIFE = 30 * DAY
/** 処理した知らせの ID を、覚えておく長さ */
export const EVENT_LIFE = 7 * DAY

export interface LicenseDeps {
  store: LicenseStore
  signer: Signer
  /** 窓口の名前（/v1/webhook/<name>）→ 支払いの会社 */
  payments: Record<string, PaymentProvider>
  /** 申し込みと、契約の管理に使う会社の名前。設定が済んでいなければ null */
  checkoutWith: string | null
  prices: Record<Plan, Price | null>
  clock: Clock
  logger: Logger
  random?: RandomBytes
}

export interface Reply {
  status: number
  body: Record<string, unknown>
}

const ok = (body: Record<string, unknown> = {}): Reply => ({ status: 200, body })
const fail = (status: number, error: string): Reply => ({ status, body: { error } })
const BAD_REQUEST = fail(400, 'bad_request')
// 番号が無いときと、止まっているときは、同じ返事にする（番号があるかどうかを、探らせない）
const NOT_FOUND = fail(404, 'not_found')

const isDevice = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value)

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 254) return null
  const email = value.trim().toLowerCase()
  return /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/.test(email) ? email : null
}

/** いま、使えるか。止まっていない、かつ、期限（と猶予）の内 */
export function usable(license: LicenseRecord, now: number): boolean {
  if (license.status === 'stopped') return false
  // 試用と、解約されたものは、期限まで。続いている契約は、支払いが遅れても、期限＋3日まで
  if (license.trial || license.status === 'canceled') return now < license.paidUntil
  return now < license.paidUntil + GRACE
}

/** 登録できる端末の数。dev は 5、team は 人数×5、試用は 2 */
export const deviceLimit = (license: Pick<LicenseRecord, 'plan' | 'seats' | 'trial'>): number =>
  license.trial ? TRIAL_DEVICES : license.plan === 'team' ? license.seats * DEVICES_PER_SEAT : DEVICES_PER_SEAT

export type LicenseService = ReturnType<typeof createLicenseService>

export function createLicenseService(deps: LicenseDeps) {
  const { store, logger, clock } = deps

  const token = (license: LicenseRecord, device: string, now: number) =>
    buildToken(deps.signer, { lic: license.id, plan: license.plan, seats: license.seats, sub: device, trial: license.trial, paidUntil: license.paidUntil }, now)

  /** 番号から、使えるライセンスを探す */
  async function find(licenseKey: unknown, now: number): Promise<LicenseRecord | null> {
    const key = normalizeLicenseKey(licenseKey)
    const license = key ? await store.byKeyHash(licenseKeyHash(key)) : null
    return license && usable(license, now) ? license : null
  }

  async function applyEvent(provider: string, event: PaymentEvent, now: number): Promise<void> {
    let license = await store.bySubscription(provider, event.subscriptionId)

    if (event.kind !== 'active') {
      if (!license) return logger.warn('webhook_unknown_subscription', { provider, kind: event.kind })
      if (event.kind === 'refunded') {
        await store.update(license.id, { status: 'stopped', eventAt: Math.max(license.eventAt, event.at) }, now)
        return logger.info('license_stopped', { lic: license.id })
      }
      // 古い知らせが、あとから届いたとき。返金で止めたものも、ここでは戻さない
      if (event.at < license.eventAt || license.status === 'stopped') return
      await store.update(license.id, { status: event.kind, eventAt: event.at }, now)
      return logger.info('license_' + event.kind, { lic: license.id })
    }

    if (!license) {
      if (!event.plan) return logger.warn('webhook_unknown_plan', { provider })
      const record: LicenseRecord = {
        id: newLicenseId(deps.random),
        keyHash: null,
        plan: event.plan,
        seats: event.seats,
        status: 'active',
        paidUntil: event.paidUntil,
        trial: false,
        email: null,
        provider,
        customerId: event.customerId,
        subscriptionId: event.subscriptionId,
        devices: {},
        eventAt: event.at,
        createdAt: now,
        updatedAt: now,
      }
      let made = await store.createPaid(record, event.claim, now + CLAIM_LIFE)
      if (made === 'claim_used') {
        // 同じ claim で、2つめの契約ができた。ライセンスは作るが、アプリからは受け取れない（持ち主が、手で対応する）
        logger.warn('claim_conflict', { lic: record.id })
        made = await store.createPaid(record, null, 0)
      }
      if (made === 'ok') return logger.info('license_created', { lic: record.id, plan: record.plan, claimable: event.claim !== null })
      // 同じ契約の知らせが、同時に2つ届いた。もう一方が作ったものを、新しくする
      license = await store.bySubscription(provider, event.subscriptionId)
      if (!license) return
    }
    if (event.at < license.eventAt) return
    // 返金で止めたあとは、次の期間の支払いが済むまで、戻さない
    if (license.status === 'stopped' && event.paidUntil <= license.paidUntil) return
    await store.update(
      license.id,
      {
        status: 'active',
        plan: event.plan ?? license.plan,
        seats: event.plan ? event.seats : license.seats,
        paidUntil: event.paidUntil,
        eventAt: event.at,
        ...(event.customerId ? { customerId: event.customerId } : {}),
      },
      now,
    )
    logger.info('license_renewed', { lic: license.id })
  }

  return {
    /** POST /v1/trial：試用（14日・dev・端末2台）。メールアドレス1つにつき1回 */
    async trial(input: Record<string, unknown>): Promise<Reply> {
      const email = normalizeEmail(input.email)
      if (!email || !isDevice(input.device)) return BAD_REQUEST
      const now = clock()
      const licenseKey = newLicenseKey(deps.random)
      const record: LicenseRecord = {
        id: newLicenseId(deps.random),
        keyHash: licenseKeyHash(licenseKey),
        plan: 'dev',
        seats: 1,
        status: 'active',
        paidUntil: now + TRIAL_DAYS * DAY,
        trial: true,
        email,
        provider: null,
        customerId: null,
        subscriptionId: null,
        devices: { [input.device]: now },
        eventAt: 0,
        createdAt: now,
        updatedAt: now,
      }
      // メールアドレスを替えるだけで、同じ端末から何度も試用できないように、端末のしるしも控える
      const marks = [sha256Hex(email), sha256Hex('device:' + input.device)]
      if (!(await store.createTrial(record, marks))) return fail(409, 'trial_used')
      logger.info('trial_started', { lic: record.id })
      return ok({ licenseKey })
    },

    /** POST /v1/checkout：支払いのページを作る */
    async checkout(input: Record<string, unknown>): Promise<Reply> {
      const plan = input.plan
      if (plan !== 'dev' && plan !== 'team') return BAD_REQUEST
      const seats = plan === 'team' ? (input.seats ?? 1) : 1
      if (typeof seats !== 'number' || !Number.isInteger(seats) || seats < 1 || seats > MAX_SEATS) return BAD_REQUEST
      if (typeof input.claim !== 'string' || !/^[0-9a-f]{64}$/.test(input.claim)) return BAD_REQUEST
      const email = input.email === undefined || input.email === null ? null : normalizeEmail(input.email)
      if (input.email !== undefined && input.email !== null && !email) return BAD_REQUEST
      const provider = deps.checkoutWith ? deps.payments[deps.checkoutWith] : undefined
      if (!provider) return fail(503, 'unavailable')
      try {
        return ok({ url: await provider.createCheckout({ plan, seats, claim: input.claim, email }) })
      } catch (error) {
        logger.warn('checkout_failed', { provider: provider.name, reason: errorCode(error) })
        return fail(502, 'payment_failed')
      }
    },

    /** POST /v1/claim：支払いが済んでいれば、番号を、1回だけ渡す。番号は、このときに作る（それまで、どこにも置かない） */
    async claim(input: Record<string, unknown>): Promise<Reply> {
      const secret = input.claimSecret
      if (typeof secret !== 'string' || secret.length < 16 || secret.length > 200) return BAD_REQUEST
      const licenseKey = newLicenseKey(deps.random)
      const result = await store.takeClaim(sha256Hex(secret), licenseKeyHash(licenseKey), clock())
      if (result === 'pending') return fail(404, 'pending')
      if (result === 'gone') return fail(410, 'gone')
      logger.info('claim_taken')
      return ok({ licenseKey })
    },

    /** POST /v1/activate：端末を登録して、札を渡す */
    async activate(input: Record<string, unknown>): Promise<Reply> {
      if (typeof input.licenseKey !== 'string' || !isDevice(input.device)) return BAD_REQUEST
      const now = clock()
      const license = await find(input.licenseKey, now)
      if (!license) return NOT_FOUND
      if ((await store.addDevice(license.id, input.device, deviceLimit(license), now)) === 'full') return fail(409, 'too_many_devices')
      return ok({ token: await token(license, input.device, now) })
    },

    /** POST /v1/refresh：登録してある端末に、新しい札を渡す */
    async refresh(input: Record<string, unknown>): Promise<Reply> {
      if (typeof input.licenseKey !== 'string' || !isDevice(input.device)) return BAD_REQUEST
      const now = clock()
      const license = await find(input.licenseKey, now)
      if (!license) return NOT_FOUND
      if (!Object.hasOwn(license.devices, input.device)) return fail(409, 'not_activated')
      return ok({ token: await token(license, input.device, now) })
    },

    /** POST /v1/deactivate：端末の登録を外す。番号が無くても、同じ返事（{}）を返す */
    async deactivate(input: Record<string, unknown>): Promise<Reply> {
      if (typeof input.licenseKey !== 'string' || !isDevice(input.device)) return BAD_REQUEST
      const key = normalizeLicenseKey(input.licenseKey)
      const license = key ? await store.byKeyHash(licenseKeyHash(key)) : null
      if (license) await store.removeDevice(license.id, input.device, clock())
      return ok()
    },

    /** POST /v1/portal：契約の管理のページ。止まったあとも、開ける（領収書を見たり、契約し直したりするため） */
    async portal(input: Record<string, unknown>): Promise<Reply> {
      if (typeof input.licenseKey !== 'string') return BAD_REQUEST
      const key = normalizeLicenseKey(input.licenseKey)
      const license = key ? await store.byKeyHash(licenseKeyHash(key)) : null
      const provider = license?.provider ? deps.payments[license.provider] : undefined
      if (!license || !provider || !license.customerId) return NOT_FOUND
      try {
        return ok({ url: await provider.createPortal(license.customerId, license.subscriptionId) })
      } catch (error) {
        logger.warn('portal_failed', { provider: provider.name, reason: errorCode(error) })
        return fail(502, 'payment_failed')
      }
    },

    /** GET /v1/plans：プランと値段の一覧。値段が決まっていなければ null */
    plans(): Reply {
      return ok({
        plans: [
          { id: 'dev', price: deps.prices.dev, perSeat: false, devices: DEVICES_PER_SEAT },
          { id: 'team', price: deps.prices.team, perSeat: true, devicesPerSeat: DEVICES_PER_SEAT, minSeats: 1, maxSeats: MAX_SEATS },
        ],
        trial: { days: TRIAL_DAYS, plan: 'dev', devices: TRIAL_DEVICES },
      })
    },

    /** POST /v1/webhook/{provider}：支払いの会社からの知らせ。`rawBody` は、届いた本文そのまま */
    async webhook(providerName: string, rawBody: string, headers: Record<string, string>): Promise<Reply> {
      const provider = Object.hasOwn(deps.payments, providerName) ? deps.payments[providerName] : undefined
      if (!provider) return NOT_FOUND
      const now = clock()
      if (!provider.verifyWebhook(rawBody, headers, now)) {
        logger.warn('webhook_bad_signature', { provider: provider.name })
        return fail(401, 'bad_signature')
      }
      const event = provider.parseWebhook(rawBody)
      if (!event) return ok()
      // 同じ知らせは、2回処理しない（使い回しを防ぐ）
      const mark = provider.name + ':' + event.id
      if (!(await store.markEvent(mark, now + EVENT_LIFE))) {
        logger.info('webhook_repeated', { provider: provider.name })
        return ok()
      }
      try {
        await applyEvent(provider.name, event, now)
      } catch (error) {
        // 処理できなかったときは、控えを消す（支払いの会社が、あとで送り直してくる）
        await store.unmarkEvent(mark)
        throw error
      }
      return ok()
    },
  }
}
