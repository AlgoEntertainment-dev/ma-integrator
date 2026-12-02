import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../shared/util.ts'
import { createFakePayments } from './fake.ts'
import { createPaddle, type PaddleConfig } from './paddle.ts'
import { signatureHeader, verifySignature } from './signature.ts'
import type { HttpCall } from './types.ts'

// どれも、試験のために、ここで作った値（本物の鍵ではない）
const CONFIG: PaddleConfig = { environment: 'sandbox', apiKey: 'test-api-key-not-real', webhookSecret: 'test-webhook-secret-not-real', prices: { dev: 'pri_dev01', team: 'pri_team01' } }
const NOW = 1_800_000_000
const CLAIM = sha256Hex('claim-secret')

/** 送らずに、組み立てた中身だけを控える */
function recorder(answer: { status: number; body: unknown }) {
  const calls: Parameters<HttpCall>[0][] = []
  const http: HttpCall = async (request) => {
    calls.push(request)
    return { status: answer.status, body: JSON.stringify(answer.body) }
  }
  return { calls, http }
}

describe('Paddle：支払いのページ', () => {
  it('POST /transactions に、値段の ID・人数・付けるデータを送って、checkout.url を返す', async () => {
    const { calls, http } = recorder({ status: 201, body: { data: { id: 'txn_01', checkout: { url: 'https://pay.example.com/?_ptxn=txn_01' } } } })
    const url = await createPaddle(CONFIG, http).createCheckout({ plan: 'team', seats: 7, claim: CLAIM, email: 'taro@example.com' })
    expect(url).toBe('https://pay.example.com/?_ptxn=txn_01')
    expect(calls.length).toBe(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe('https://sandbox-api.paddle.com/transactions')
    expect(calls[0].headers).toEqual({ authorization: 'Bearer test-api-key-not-real', 'content-type': 'application/json' })
    expect(JSON.parse(calls[0].body)).toEqual({
      items: [{ price_id: 'pri_team01', quantity: 7 }],
      collection_mode: 'automatic',
      custom_data: { claim: CLAIM, plan: 'team', seats: 7 },
    })
    // メールアドレスは、支払いの会社に送らない（支払いのページで、本人が入れる）
    expect(calls[0].body).not.toContain('taro')
  })

  it('本番（live）は、宛先が違う。dev は、1人ぶん', async () => {
    const { calls, http } = recorder({ status: 201, body: { data: { checkout: { url: 'https://pay.example.com/x' } } } })
    await createPaddle({ ...CONFIG, environment: 'live' }, http).createCheckout({ plan: 'dev', seats: 1, claim: CLAIM, email: null })
    expect(calls[0].url).toBe('https://api.paddle.com/transactions')
    expect(JSON.parse(calls[0].body).items).toEqual([{ price_id: 'pri_dev01', quantity: 1 }])
  })

  it('断られたとき・URL が無いときは、エラー。エラーの文に、返事の中身は入れない', async () => {
    const refused = recorder({ status: 403, body: { error: { detail: 'くわしい理由 test-api-key-not-real' } } })
    await expect(createPaddle(CONFIG, refused.http).createCheckout({ plan: 'dev', seats: 1, claim: CLAIM, email: null })).rejects.toThrow(/^paddle_http_403$/)
    const empty = recorder({ status: 201, body: { data: { checkout: { url: null } } } })
    await expect(createPaddle(CONFIG, empty.http).createCheckout({ plan: 'dev', seats: 1, claim: CLAIM, email: null })).rejects.toThrow('paddle_no_checkout_url')
    const notHttps = recorder({ status: 201, body: { data: { checkout: { url: 'javascript:alert(1)' } } } })
    await expect(createPaddle(CONFIG, notHttps.http).createCheckout({ plan: 'dev', seats: 1, claim: CLAIM, email: null })).rejects.toThrow('paddle_no_checkout_url')
  })

  it('契約の管理のページ：POST /customers/{id}/portal-sessions', async () => {
    const { calls, http } = recorder({ status: 201, body: { data: { urls: { general: { overview: 'https://customer-portal.example.com/cpl_01' } } } } })
    const paddle = createPaddle(CONFIG, http)
    expect(await paddle.createPortal('ctm_01abc', 'sub_01abc')).toBe('https://customer-portal.example.com/cpl_01')
    expect(calls[0].url).toBe('https://sandbox-api.paddle.com/customers/ctm_01abc/portal-sessions')
    expect(JSON.parse(calls[0].body)).toEqual({ subscription_ids: ['sub_01abc'] })
    // 客の ID は、道（URL）に入るので、決まった形だけを通す
    await expect(paddle.createPortal('ctm_01/../../transactions', null)).rejects.toThrow('paddle_bad_customer')
    expect(calls.length).toBe(1)
  })
})

describe('Paddle：知らせの署名', () => {
  const paddle = createPaddle(CONFIG, async () => ({ status: 500, body: '' }))
  const body = JSON.stringify({ event_id: 'evt_01', event_type: 'subscription.created', occurred_at: '2027-01-15T08:00:00.000Z', data: {} })
  // Paddle の決まり：ts + ":" + 本文そのまま、を HMAC-SHA256 して、16進にする
  const h1 = (ts: number, text = body, secret = CONFIG.webhookSecret) => createHmac('sha256', secret).update(`${ts}:${text}`).digest('hex')
  const check = (header: string | undefined, text = body, now = NOW) => paddle.verifyWebhook(text, header === undefined ? {} : { 'paddle-signature': header }, now)

  it('正しい署名は、通る', () => {
    expect(check(`ts=${NOW};h1=${h1(NOW)}`)).toBe(true)
    expect(signatureHeader(CONFIG.webhookSecret, NOW, body)).toBe(`ts=${NOW};h1=${h1(NOW)}`)
    // 秘密を替えている途中は、h1 が2つ付く。どれかが合えばよい
    expect(check(`ts=${NOW};h1=${h1(NOW, body, 'old-secret')};h1=${h1(NOW)}`)).toBe(true)
  })

  it('署名が違う・本文が違う・秘密が違う・形が違うものは、通らない', () => {
    expect(check(`ts=${NOW};h1=${h1(NOW).replace(/^./, (c) => (c === '0' ? '1' : '0'))}`)).toBe(false)
    expect(check(`ts=${NOW};h1=${h1(NOW)}`, body + '\n')).toBe(false)
    expect(check(`ts=${NOW};h1=${h1(NOW, body, 'wrong')}`)).toBe(false)
    expect(check(`ts=${NOW + 1};h1=${h1(NOW)}`)).toBe(false)
    for (const header of [undefined, '', 'h1=' + h1(NOW), 'ts=' + NOW, `ts=abc;h1=${h1(NOW)}`, `ts=${NOW};h1=`, 'でたらめ']) expect(check(header)).toBe(false)
    expect(verifySignature('', `ts=${NOW};h1=${h1(NOW, body, '')}`, body, NOW)).toBe(false)
  })

  it('時刻のずれは、5 分まで', () => {
    const header = `ts=${NOW};h1=${h1(NOW)}`
    expect(check(header, body, NOW + 300)).toBe(true)
    expect(check(header, body, NOW + 301)).toBe(false)
    expect(check(header, body, NOW - 300)).toBe(true)
    expect(check(header, body, NOW - 301)).toBe(false)
  })
})

describe('Paddle：知らせを読む', () => {
  const paddle = createPaddle(CONFIG, async () => ({ status: 500, body: '' }))
  const subscription = (status: string, extra: Record<string, unknown> = {}) => ({
    id: 'sub_01abc',
    status,
    customer_id: 'ctm_01abc',
    current_billing_period: { starts_at: '2027-01-15T08:00:00Z', ends_at: '2027-02-15T08:00:00Z' },
    items: [{ quantity: 4, price: { id: 'pri_team01' } }],
    custom_data: { claim: CLAIM, plan: 'team', seats: 4 },
    ...extra,
  })
  const read = (type: string, data: unknown, id = 'evt_01') => paddle.parseWebhook(JSON.stringify({ event_id: id, event_type: type, occurred_at: '2027-01-15T08:00:05.000Z', data }))
  const at = Date.parse('2027-01-15T08:00:05Z') / 1000
  const paidUntil = Date.parse('2027-02-15T08:00:00Z') / 1000

  it('契約ができた・有効になった・更新された → 有効（プラン・人数・契約の期限・claim）', () => {
    for (const type of ['subscription.created', 'subscription.activated', 'subscription.updated']) {
      expect(read(type, subscription('active'))).toEqual({ id: 'evt_01', at, subscriptionId: 'sub_01abc', kind: 'active', plan: 'team', seats: 4, paidUntil, customerId: 'ctm_01abc', claim: CLAIM })
    }
    expect(read('subscription.trialing', subscription('trialing'))).toMatchObject({ kind: 'active' })
  })

  it('プランは、値段の ID から決める（付けたデータより、確か）。dev は、1人ぶん', () => {
    const dev = read('subscription.created', subscription('active', { items: [{ quantity: 9, price: { id: 'pri_dev01' } }], custom_data: { claim: CLAIM, plan: 'team', seats: 9 } }))
    expect(dev).toMatchObject({ kind: 'active', plan: 'dev', seats: 1 })
    // 値段の ID が、設定に無いときだけ、付けたデータを見る。それも無ければ、プランは分からない（null）
    expect(read('subscription.created', subscription('active', { items: [{ quantity: 2, price: { id: 'pri_other' } }] }))).toMatchObject({ plan: 'team', seats: 2 })
    expect(read('subscription.created', subscription('active', { items: [{ quantity: 2, price: { id: 'pri_other' } }], custom_data: null }))).toMatchObject({ plan: null, claim: null })
    // 人数は、1〜500 に収める
    expect(read('subscription.updated', subscription('active', { items: [{ quantity: 9999, price: { id: 'pri_team01' } }] }))).toMatchObject({ seats: 500 })
    // claim の形が違えば、使わない
    expect(read('subscription.created', subscription('active', { custom_data: { claim: 'short', plan: 'team' } }))).toMatchObject({ claim: null })
  })

  it('支払いが遅れている・解約された・止められた', () => {
    expect(read('subscription.past_due', subscription('past_due'))).toEqual({ id: 'evt_01', at, subscriptionId: 'sub_01abc', kind: 'past_due' })
    expect(read('subscription.updated', subscription('past_due'))).toMatchObject({ kind: 'past_due' })
    expect(read('subscription.canceled', subscription('canceled', { current_billing_period: null }))).toEqual({ id: 'evt_01', at, subscriptionId: 'sub_01abc', kind: 'canceled' })
    expect(read('subscription.paused', subscription('paused'))).toMatchObject({ kind: 'canceled' })
  })

  it('返金された（承認された、全額のものだけ）', () => {
    const adjustment = (extra: Record<string, unknown> = {}) => ({ id: 'adj_01', action: 'refund', type: 'full', status: 'approved', subscription_id: 'sub_01abc', transaction_id: 'txn_01', ...extra })
    expect(read('adjustment.created', adjustment())).toEqual({ id: 'evt_01', at, subscriptionId: 'sub_01abc', kind: 'refunded' })
    expect(read('adjustment.updated', adjustment())).toMatchObject({ kind: 'refunded' })
    expect(read('adjustment.created', adjustment({ action: 'chargeback' }))).toMatchObject({ kind: 'refunded' })
    expect(read('adjustment.created', adjustment({ status: 'pending_approval' }))).toBeNull()
    expect(read('adjustment.created', adjustment({ status: 'rejected' }))).toBeNull()
    expect(read('adjustment.created', adjustment({ type: 'partial' }))).toBeNull()
    expect(read('adjustment.created', adjustment({ action: 'credit' }))).toBeNull()
    expect(read('adjustment.created', adjustment({ subscription_id: null }))).toBeNull()
  })

  it('関係のない知らせ・形が違う知らせは、読まない', () => {
    expect(read('transaction.completed', { id: 'txn_01', status: 'completed' })).toBeNull()
    expect(read('customer.created', { id: 'ctm_01' })).toBeNull()
    expect(read('subscription.created', subscription('active', { current_billing_period: null }))).toBeNull()
    expect(read('subscription.created', { status: 'active' })).toBeNull()
    expect(paddle.parseWebhook('JSON ではない')).toBeNull()
    expect(paddle.parseWebhook(JSON.stringify({ event_type: 'subscription.created', data: subscription('active') }))).toBeNull()
  })
})

describe('疑似の支払い', () => {
  it('申し込み → 支払い → 署名つきの知らせ。知らせは、自分の署名でだけ通る', async () => {
    let now = NOW
    const fake = createFakePayments({ baseUrl: 'http://127.0.0.1:8787', secret: 'fake-secret', clock: () => now })
    const url = await fake.createCheckout({ plan: 'team', seats: 3, claim: CLAIM, email: null })
    const id = url.split('/').at(-1)!
    expect(fake.pending(id)).toMatchObject({ plan: 'team', seats: 3 })
    const webhook = fake.pay(id)!
    // 同じ申し込みは、1回しか支払えない
    expect(fake.pay(id)).toBeNull()
    expect(fake.pending(id)).toBeNull()
    expect(fake.verifyWebhook(webhook.body, webhook.headers, now)).toBe(true)
    expect(fake.verifyWebhook(webhook.body, webhook.headers, now + 301)).toBe(false)
    expect(createFakePayments({ baseUrl: '', secret: 'other', clock: () => now }).verifyWebhook(webhook.body, webhook.headers, now)).toBe(false)
    const event = fake.parseWebhook(webhook.body)!
    expect(event).toMatchObject({ kind: 'active', plan: 'team', seats: 3, claim: CLAIM, paidUntil: now + 30 * 86400 })
    now += 60
    expect(fake.parseWebhook(fake.notify('renewed', event.subscriptionId)!.body)).toMatchObject({ kind: 'active', paidUntil: NOW + 60 * 86400, at: now })
    expect(fake.parseWebhook(fake.notify('refunded', event.subscriptionId)!.body)).toMatchObject({ kind: 'refunded', subscriptionId: event.subscriptionId })
    expect(fake.notify('canceled', 'fsub_unknown')).toBeNull()
  })
})
