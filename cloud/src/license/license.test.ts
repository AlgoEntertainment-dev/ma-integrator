import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createFakePayments, type SignedWebhook } from '../payments/fake.ts'
import { signatureHeader } from '../payments/signature.ts'
import { DAY, MemoryCounters, sha256Hex, type LogFields, type Logger } from '../shared/util.ts'
import { handleLicenseHttp } from './http.ts'
import { KEY_ALPHABET, KEY_PATTERN, licenseKeyHash, newLicenseKey, normalizeLicenseKey } from './key.ts'
import { MemoryLicenseStore } from './memory.ts'
import { createLicenseService } from './service.ts'
import { buildToken, createKmsSigner, createLocalSigner, GRACE, kidOf, TOKEN_LIFE, tokenExpiry, verifyToken, type TokenPayload } from './token.ts'

const DEVICE = 'e'.repeat(32)
const IP = '203.0.113.7'
const SECRET = 'fake-webhook-secret-for-tests'

function setup() {
  let now = 1_800_000_000
  const clock = () => now
  const logs: { event: string; fields?: LogFields }[] = []
  const logger: Logger = { info: (event, fields) => logs.push({ event, fields }), warn: (event, fields) => logs.push({ event, fields }) }
  const store = new MemoryLicenseStore()
  const local = createLocalSigner()
  const fake = createFakePayments({ baseUrl: 'http://127.0.0.1:8787', secret: SECRET, clock })
  const service = createLicenseService({ store, signer: local.signer, payments: { fake }, checkoutWith: 'fake', prices: { dev: { amount: 1200, currency: 'JPY', interval: 'month' }, team: null }, clock, logger })
  const deps = { service, counters: new MemoryCounters(), clock, logger }
  let caller = 0

  /** 窓口を呼ぶ。回数の制限に当たらないように、呼ぶたびに IP アドレスを変える（`ip` を渡したときは、それを使う） */
  async function call(path: string, body: unknown = {}, options: { ip?: string; method?: string; headers?: Record<string, string> } = {}) {
    const reply = await handleLicenseHttp(deps, {
      method: options.method ?? 'POST',
      path,
      headers: options.headers ?? {},
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ip: options.ip ?? '198.51.100.' + ++caller,
    })
    return reply as { status: number; body: Record<string, any> }
  }
  const deliver = (webhook: SignedWebhook | null) => call('/v1/webhook/fake', webhook!.body, { headers: webhook!.headers })

  /** 申し込み → 支払い → 番号の受け取り、までを通す */
  async function buy(plan: 'dev' | 'team' = 'dev', seats?: number) {
    const claimSecret = 'claim-secret-' + Math.random().toString(36).slice(2).padEnd(12, '0')
    const checkout = await call('/v1/checkout', { plan, seats, claim: sha256Hex(claimSecret) })
    const checkoutId = String(checkout.body.url).split('/').at(-1)!
    await deliver(fake.pay(checkoutId))
    const claimed = await call('/v1/claim', { claimSecret })
    const licenseKey = claimed.body.licenseKey as string
    const record = (await store.byKeyHash(licenseKeyHash(licenseKey)))!
    return { claimSecret, checkout, claimed, licenseKey, lic: record.id, subscription: record.subscriptionId! }
  }

  const read = (token: string) => verifyToken(token, { [local.kid]: local.publicKey })
  return { call, deliver, buy, read, store, fake, local, logs, deps, now: () => now, advance: (seconds: number) => (now += seconds) }
}

describe('ライセンスの番号', () => {
  it('決まった形（MAIC-XXXXX-…、読み間違えにくい30種類の文字）で、毎回違う', () => {
    expect(new Set(KEY_ALPHABET).size).toBe(30)
    expect(KEY_ALPHABET).not.toMatch(/[ILOU01]/)
    const keys = new Set<string>()
    const seen = new Set<string>()
    for (let n = 0; n < 2000; n++) {
      const key = newLicenseKey()
      expect(key).toMatch(KEY_PATTERN)
      expect(key.length).toBe(34)
      keys.add(key)
      for (const letter of key.slice(5).replaceAll('-', '')) seen.add(letter)
    }
    expect(keys.size).toBe(2000)
    // 30種類の文字が、全部使われる。25文字で、約122ビット
    expect(seen.size).toBe(30)
    expect(25 * Math.log2(30)).toBeGreaterThan(122)
  })

  it('どの文字も、同じ確からしさで出る（かたよりのある値は、捨てて取り直す）', () => {
    // 240 以上の値（捨てる）と、小さい値を混ぜて渡す
    const bytes = [250, 0, 255, 29, 240, 30, 239]
    let at = 0
    const key = newLicenseKey((size) => Uint8Array.from({ length: size }, () => bytes[at++ % bytes.length]))
    expect(key.slice(5, 10)).toBe('A9A9A')
    const counts = new Map<string, number>()
    for (let n = 0; n < 4000; n++) for (const letter of newLicenseKey().slice(5).replaceAll('-', '')) counts.set(letter, (counts.get(letter) ?? 0) + 1)
    // 10万文字を30種類に分けるので、1種類あたり、およそ 3333。大きくは、ずれない
    for (const count of counts.values()) expect(Math.abs(count - 100_000 / 30)).toBeLessThan(400)
  })

  it('入力は、空白と大文字・小文字をそろえる。形が違えば、受け付けない', () => {
    const key = newLicenseKey()
    expect(normalizeLicenseKey('  ' + key.toLowerCase() + '\n')).toBe(key)
    for (const bad of [key.slice(0, -1), key.replace('MAIC', 'XXXX'), key.replaceAll('-', ''), key.slice(0, 5) + 'O' + key.slice(6), 12345, null, 'x'.repeat(500)]) expect(normalizeLicenseKey(bad)).toBeNull()
  })

  it('サーバーが持つのは、番号の SHA-256 だけ。記録にも、番号は出ない', async () => {
    const t = setup()
    const trial = await t.call('/v1/trial', { email: 'Taro@Example.com', device: DEVICE })
    const bought = await t.buy()
    await t.call('/v1/activate', { licenseKey: bought.licenseKey, device: DEVICE })
    const stored = JSON.stringify([...t.store.licenses.values(), ...t.store.claims.entries(), ...t.store.marks, ...t.store.events])
    const logged = JSON.stringify(t.logs)
    for (const key of [trial.body.licenseKey as string, bought.licenseKey]) {
      expect(key).toMatch(KEY_PATTERN)
      expect(stored).not.toContain(key)
      expect(logged).not.toContain(key)
      expect(stored).toContain(createHash('sha256').update(key).digest('hex'))
    }
    // 記録には、メールアドレス・端末の識別子・受け取りの乱数も出ない
    for (const secret of ['taro@example.com', 'Taro@Example.com', DEVICE, bought.claimSecret, sha256Hex(bought.claimSecret)]) expect(logged).not.toContain(secret)
  })
})

describe('試用', () => {
  it('14日・dev・端末は2台まで。番号を返す', async () => {
    const t = setup()
    const trial = await t.call('/v1/trial', { email: 'taro@example.com', device: DEVICE })
    expect(trial.status).toBe(200)
    const licenseKey = trial.body.licenseKey as string
    const activated = await t.call('/v1/activate', { licenseKey, device: DEVICE })
    const payload = t.read(activated.body.token)!
    expect(payload).toMatchObject({ v: 1, plan: 'dev', seats: 1, sub: DEVICE, trial: true, paidUntil: t.now() + 14 * DAY })
    expect((await t.call('/v1/activate', { licenseKey, device: 'second-device' })).status).toBe(200)
    expect((await t.call('/v1/activate', { licenseKey, device: 'third-device' })).body).toEqual({ error: 'too_many_devices' })
    // 14日たつと、止まる（記録は、消さない）
    t.advance(14 * DAY)
    expect(await t.call('/v1/refresh', { licenseKey, device: DEVICE })).toEqual({ status: 404, body: { error: 'not_found' } })
    expect(t.store.licenses.size).toBe(1)
  })

  it('メールアドレス1つにつき1回（大文字・小文字や、前後の空白を変えても同じ）。同じ端末からも1回', async () => {
    const t = setup()
    expect((await t.call('/v1/trial', { email: 'taro@example.com', device: DEVICE })).status).toBe(200)
    expect(await t.call('/v1/trial', { email: ' TARO@example.com ', device: 'another-device' })).toEqual({ status: 409, body: { error: 'trial_used' } })
    expect(await t.call('/v1/trial', { email: 'jiro@example.com', device: DEVICE })).toEqual({ status: 409, body: { error: 'trial_used' } })
    expect((await t.call('/v1/trial', { email: 'jiro@example.com', device: 'another-device' })).status).toBe(200)
    expect(t.store.licenses.size).toBe(2)
    // 試用のしるしは、メールアドレスそのものではなく、SHA-256
    expect(t.store.marks.has(sha256Hex('taro@example.com'))).toBe(true)
    expect(JSON.stringify([...t.store.marks])).not.toContain('example.com')
  })

  it('形が違えば bad_request', async () => {
    const t = setup()
    for (const body of [{ email: 'メールではない', device: DEVICE }, { email: 'a@b', device: DEVICE }, { email: 'taro@example.com', device: 'short' }, { email: 'taro@example.com', device: 'has space in it' }, { device: DEVICE }]) {
      expect(await t.call('/v1/trial', body)).toEqual({ status: 400, body: { error: 'bad_request' } })
    }
    expect(await t.call('/v1/trial', '{こわれた JSON')).toEqual({ status: 400, body: { error: 'bad_request' } })
  })
})

describe('申し込み → 知らせ → 番号の受け取り → 札', () => {
  it('支払いが済むまでは pending。済んだら、番号を1回だけ受け取れる', async () => {
    const t = setup()
    const claimSecret = 'app-made-random-secret-0001'
    const checkout = await t.call('/v1/checkout', { plan: 'dev', claim: sha256Hex(claimSecret), email: 'taro@example.com' })
    expect(checkout.status).toBe(200)
    expect(checkout.body.url).toMatch(/^http:\/\/127\.0\.0\.1:8787\/fake\/pay\/fchk_[0-9a-f]+$/)
    // 支払いのページの URL に、メールアドレスや claim は入らない
    expect(checkout.body.url).not.toContain('taro')
    expect(await t.call('/v1/claim', { claimSecret })).toEqual({ status: 404, body: { error: 'pending' } })

    const paid = await t.deliver(t.fake.pay(String(checkout.body.url).split('/').at(-1)!))
    expect(paid).toEqual({ status: 200, body: {} })
    // 乱数を知らない人は、受け取れない
    expect(await t.call('/v1/claim', { claimSecret: 'someone-elses-guess-0001' })).toEqual({ status: 404, body: { error: 'pending' } })
    expect(await t.call('/v1/claim', { claimSecret: sha256Hex(claimSecret) })).toEqual({ status: 404, body: { error: 'pending' } })

    const claimed = await t.call('/v1/claim', { claimSecret })
    expect(claimed.status).toBe(200)
    expect(claimed.body.licenseKey).toMatch(KEY_PATTERN)
    expect(await t.call('/v1/claim', { claimSecret })).toEqual({ status: 410, body: { error: 'gone' } })

    const licenseKey = claimed.body.licenseKey as string
    const activated = await t.call('/v1/activate', { licenseKey, device: DEVICE })
    expect(t.read(activated.body.token)).toMatchObject({ plan: 'dev', seats: 1, sub: DEVICE, trial: false, paidUntil: t.now() + 30 * DAY })

    // 取り直し（refresh）は、登録した端末だけ
    t.advance(DAY)
    const refreshed = await t.call('/v1/refresh', { licenseKey, device: DEVICE })
    expect(t.read(refreshed.body.token)!.iat).toBe(t.now())
    expect(await t.call('/v1/refresh', { licenseKey, device: 'not-registered' })).toEqual({ status: 409, body: { error: 'not_activated' } })

    // 登録を外す。外したら、取り直せない。もう一度、登録はできる
    expect(await t.call('/v1/deactivate', { licenseKey, device: DEVICE })).toEqual({ status: 200, body: {} })
    expect(await t.call('/v1/refresh', { licenseKey, device: DEVICE })).toEqual({ status: 409, body: { error: 'not_activated' } })
    expect((await t.call('/v1/activate', { licenseKey, device: DEVICE })).status).toBe(200)
  })

  it('申し込みの形が違えば bad_request。支払いの設定が無ければ unavailable', async () => {
    const t = setup()
    const claim = sha256Hex('x')
    for (const body of [{ plan: 'pro', claim }, { plan: 'team', seats: 0, claim }, { plan: 'team', seats: 501, claim }, { plan: 'team', seats: 2.5, claim }, { plan: 'dev', claim: 'short' }, { plan: 'dev', claim: claim.toUpperCase() }, { plan: 'dev', claim, email: 'x' }]) {
      expect(await t.call('/v1/checkout', body)).toEqual({ status: 400, body: { error: 'bad_request' } })
    }
    const bare = createLicenseService({ store: t.store, signer: t.local.signer, payments: {}, checkoutWith: null, prices: { dev: null, team: null }, clock: t.now, logger: t.deps.logger })
    expect(await bare.checkout({ plan: 'dev', claim })).toEqual({ status: 503, body: { error: 'unavailable' } })
  })

  it('端末の数の上限：dev は 5、team は 人数×5', async () => {
    const t = setup()
    const dev = await t.buy('dev')
    for (let n = 1; n <= 5; n++) expect((await t.call('/v1/activate', { licenseKey: dev.licenseKey, device: 'dev-device-' + n })).status).toBe(200)
    expect(await t.call('/v1/activate', { licenseKey: dev.licenseKey, device: 'dev-device-6' })).toEqual({ status: 409, body: { error: 'too_many_devices' } })
    // もう登録してある端末は、上限でも、札を取れる
    expect((await t.call('/v1/activate', { licenseKey: dev.licenseKey, device: 'dev-device-1' })).status).toBe(200)
    // 1台外せば、1台足せる
    await t.call('/v1/deactivate', { licenseKey: dev.licenseKey, device: 'dev-device-2' })
    expect((await t.call('/v1/activate', { licenseKey: dev.licenseKey, device: 'dev-device-6' })).status).toBe(200)

    const team = await t.buy('team', 2)
    for (let n = 1; n <= 10; n++) expect((await t.call('/v1/activate', { licenseKey: team.licenseKey, device: 'team-device-' + n })).status).toBe(200)
    expect((await t.call('/v1/activate', { licenseKey: team.licenseKey, device: 'team-device-11' })).body).toEqual({ error: 'too_many_devices' })
    const token = (await t.call('/v1/activate', { licenseKey: team.licenseKey, device: 'team-device-1' })).body.token
    expect(t.read(token)).toMatchObject({ plan: 'team', seats: 2 })
  })

  it('番号が無いときと、止まっているときは、同じ返事（not_found）', async () => {
    const t = setup()
    const bought = await t.buy()
    await t.call('/v1/activate', { licenseKey: bought.licenseKey, device: DEVICE })
    await t.deliver(t.fake.notify('refunded', bought.subscription))
    const stopped = await t.call('/v1/activate', { licenseKey: bought.licenseKey, device: DEVICE })
    const missing = await t.call('/v1/activate', { licenseKey: newLicenseKey(), device: DEVICE })
    const malformed = await t.call('/v1/activate', { licenseKey: 'MAIC-12345', device: DEVICE })
    expect(stopped).toEqual({ status: 404, body: { error: 'not_found' } })
    expect(missing).toEqual(stopped)
    expect(malformed).toEqual(stopped)
    expect(await t.call('/v1/refresh', { licenseKey: bought.licenseKey, device: DEVICE })).toEqual(stopped)
    expect(await t.call('/v1/refresh', { licenseKey: newLicenseKey(), device: DEVICE })).toEqual(stopped)
    // 登録を外す窓口も、番号があるかどうかで、返事を変えない
    expect(await t.call('/v1/deactivate', { licenseKey: newLicenseKey(), device: DEVICE })).toEqual({ status: 200, body: {} })
    expect(await t.call('/v1/deactivate', { licenseKey: bought.licenseKey, device: DEVICE })).toEqual({ status: 200, body: {} })
  })

  it('契約の管理のページ：支払いをしたライセンスだけ', async () => {
    const t = setup()
    const bought = await t.buy()
    expect(await t.call('/v1/portal', { licenseKey: bought.licenseKey })).toEqual({ status: 200, body: { url: 'http://127.0.0.1:8787/fake/portal/' + bought.subscription } })
    const trial = await t.call('/v1/trial', { email: 'taro@example.com', device: DEVICE })
    expect(await t.call('/v1/portal', { licenseKey: trial.body.licenseKey })).toEqual({ status: 404, body: { error: 'not_found' } })
    expect(await t.call('/v1/portal', { licenseKey: newLicenseKey() })).toEqual({ status: 404, body: { error: 'not_found' } })
  })

  it('プランの一覧。値段は、設定から。決まっていなければ null', async () => {
    const t = setup()
    const plans = await t.call('/v1/plans', '', { method: 'GET' })
    expect(plans.status).toBe(200)
    expect(plans.body.plans).toEqual([
      { id: 'dev', price: { amount: 1200, currency: 'JPY', interval: 'month' }, perSeat: false, devices: 5 },
      { id: 'team', price: null, perSeat: true, devicesPerSeat: 5, minSeats: 1, maxSeats: 500 },
    ])
    expect(plans.body.trial).toEqual({ days: 14, plan: 'dev', devices: 2 })
  })

  it('知らない道は not_found', async () => {
    const t = setup()
    expect((await t.call('/v1/unknown')).status).toBe(404)
    expect((await t.call('/v2/activate')).status).toBe(404)
    expect((await t.call('/v1/activate/extra')).status).toBe(404)
    expect((await t.call('/v1/activate', '', { method: 'GET' })).status).toBe(404)
    expect((await t.call('/v1/webhook/paddle', '{}')).status).toBe(404)
  })
})

describe('署名つきの札', () => {
  it('中身の項目と、期限の決まり：min(いま＋14日, 契約の期限＋3日)', async () => {
    const t = setup()
    const bought = await t.buy()
    const token = (await t.call('/v1/activate', { licenseKey: bought.licenseKey, device: DEVICE })).body.token as string
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()) as TokenPayload
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'kid', 'lic', 'paidUntil', 'plan', 'seats', 'sub', 'trial', 'v'])
    expect(payload).toEqual({ v: 1, kid: t.local.kid, lic: bought.lic, plan: 'dev', seats: 1, sub: DEVICE, trial: false, iat: t.now(), exp: t.now() + 14 * DAY, paidUntil: t.now() + 30 * DAY })
    // 札に入るのは、内部の ID。番号そのものは、入らない
    expect(payload.lic).toMatch(/^lic_[0-9a-f]{20}$/)
    expect(Buffer.from(token.split('.')[0], 'base64url').toString()).not.toContain(bought.licenseKey)

    // 契約の期限が近いときは、契約の期限＋3日
    t.advance(25 * DAY)
    const late = t.read((await t.call('/v1/refresh', { licenseKey: bought.licenseKey, device: DEVICE })).body.token)!
    expect(late.exp).toBe(late.paidUntil + 3 * DAY)
    expect(late.exp).toBeLessThan(t.now() + 14 * DAY)
    expect(tokenExpiry(1000, 1000 + 100 * DAY)).toBe(1000 + TOKEN_LIFE)
    expect(tokenExpiry(1000, 1000 + DAY)).toBe(1000 + DAY + GRACE)
  })

  it('公開鍵で確かめられる。中身や sub を書き換えると、通らない', async () => {
    const { signer, publicKey, kid } = createLocalSigner()
    const keys = { [kid]: publicKey }
    const token = await buildToken(signer, { lic: 'lic_1', plan: 'dev', seats: 1, sub: DEVICE, trial: false, paidUntil: 2000 }, 1000)
    const [body, signature] = token.split('.')
    expect(verifyToken(token, keys)).toMatchObject({ sub: DEVICE, lic: 'lic_1' })
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString())
    const altered = (change: Record<string, unknown>) => Buffer.from(JSON.stringify({ ...payload, ...change })).toString('base64url') + '.' + signature
    expect(verifyToken(altered({ sub: 'f'.repeat(32) }), keys)).toBeNull()
    expect(verifyToken(altered({ plan: 'team', seats: 500 }), keys)).toBeNull()
    expect(verifyToken(altered({ exp: 9_999_999_999 }), keys)).toBeNull()
    // 署名を変えても、通らない
    expect(verifyToken(body + '.' + Buffer.alloc(64).toString('base64url'), keys)).toBeNull()
    expect(verifyToken(body + '.' + signature.slice(0, -4), keys)).toBeNull()
    expect(verifyToken(body, keys)).toBeNull()
    expect(verifyToken(token + '.x', keys)).toBeNull()
    // ほかの鍵・知らない kid でも、通らない
    const other = createLocalSigner()
    expect(verifyToken(token, { [kid]: other.publicKey })).toBeNull()
    expect(verifyToken(token, { [other.kid]: other.publicKey })).toBeNull()
    expect(verifyToken(token, {})).toBeNull()
    // 期限。時刻を渡したときだけ、確かめる
    expect(verifyToken(token, keys, payload.exp - 1)).not.toBeNull()
    expect(verifyToken(token, keys, payload.exp)).toBeNull()
  })

  it('署名するのは、<中身> の文字列（base64url のままの、ASCII のバイト列）。KMS の署名も、同じ形で使える', async () => {
    const local = createLocalSigner()
    const signedBytes: Uint8Array[] = []
    // KMS の代わり：公開鍵は SPKI の DER で返し、渡されたバイト列そのものに署名する
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(local.publicKey, 'base64')])
    const kms = await createKmsSigner({
      getPublicKey: async () => new Uint8Array(spki),
      sign: async (message) => {
        signedBytes.push(message)
        return local.signer.sign(message)
      },
    })
    expect(kms.publicKey).toBe(local.publicKey)
    expect(kms.kid).toBe(kidOf(Buffer.from(local.publicKey, 'base64')))
    expect(kms.kid).toMatch(/^[0-9a-f]{16}$/)
    const token = await buildToken(kms.signer, { lic: 'lic_1', plan: 'team', seats: 3, sub: DEVICE, trial: false, paidUntil: 5000 }, 1000)
    expect(Buffer.from(signedBytes[0]).toString('ascii')).toBe(token.split('.')[0])
    expect(verifyToken(token, { [kms.kid]: kms.publicKey })).toMatchObject({ kid: kms.kid, plan: 'team', seats: 3 })
    await expect(createKmsSigner({ getPublicKey: async () => new Uint8Array(44), sign: async () => new Uint8Array(64) })).rejects.toThrow()
  })
})

describe('知らせと、ライセンスの状態', () => {
  async function active() {
    const t = setup()
    const bought = await t.buy()
    await t.call('/v1/activate', { licenseKey: bought.licenseKey, device: DEVICE })
    const refresh = () => t.call('/v1/refresh', { licenseKey: bought.licenseKey, device: DEVICE })
    return { t, bought, refresh }
  }

  it('更新された：契約の期限が、新しくなる', async () => {
    const { t, bought, refresh } = await active()
    const first = t.read((await refresh()).body.token)!.paidUntil
    t.advance(29 * DAY)
    await t.deliver(t.fake.notify('renewed', bought.subscription))
    expect(t.read((await refresh()).body.token)!.paidUntil).toBe(first + 30 * DAY)
  })

  it('知らせが届かないまま、契約の期限を過ぎても、3日は使える。そのあと、止まる', async () => {
    const { t, refresh } = await active()
    t.advance(30 * DAY + 2 * DAY)
    const token = t.read((await refresh()).body.token)!
    expect(token.exp).toBe(token.paidUntil + 3 * DAY)
    t.advance(DAY)
    expect((await refresh()).body).toEqual({ error: 'not_found' })
  })

  it('支払いが遅れている：有効のまま（契約の期限＋3日までは使える）', async () => {
    const { t, bought, refresh } = await active()
    t.advance(30 * DAY)
    await t.deliver(t.fake.notify('past_due', bought.subscription))
    expect((await refresh()).status).toBe(200)
    t.advance(3 * DAY - 1)
    expect((await refresh()).status).toBe(200)
    t.advance(1)
    expect((await refresh()).body).toEqual({ error: 'not_found' })
    // 支払いが済んで、更新されたら、また使える
    await t.deliver(t.fake.notify('renewed', bought.subscription))
    expect((await refresh()).status).toBe(200)
  })

  it('解約された：契約の期限までは有効。そのあと、止まる（記録は、消さない）', async () => {
    const { t, bought, refresh } = await active()
    t.advance(10 * DAY)
    await t.deliver(t.fake.notify('canceled', bought.subscription))
    expect((await refresh()).status).toBe(200)
    t.advance(20 * DAY - 1)
    expect((await refresh()).status).toBe(200)
    t.advance(1)
    expect((await refresh()).body).toEqual({ error: 'not_found' })
    expect(t.store.licenses.size).toBe(1)
  })

  it('返金された：すぐに止める。同じ期間の知らせが、あとから届いても、戻さない', async () => {
    const { t, bought, refresh } = await active()
    await t.deliver(t.fake.notify('refunded', bought.subscription))
    expect((await refresh()).body).toEqual({ error: 'not_found' })
    await t.deliver(t.fake.notify('past_due', bought.subscription))
    await t.deliver(t.fake.notify('canceled', bought.subscription))
    expect((await refresh()).body).toEqual({ error: 'not_found' })
    // 次の期間の支払いが済んだら、また使える
    await t.deliver(t.fake.notify('renewed', bought.subscription))
    expect((await refresh()).status).toBe(200)
  })

  it('古い知らせが、あとから届いても、巻き戻さない', async () => {
    const { t, bought, refresh } = await active()
    const old = t.fake.notify('past_due', bought.subscription)!
    t.advance(60)
    await t.deliver(t.fake.notify('renewed', bought.subscription))
    await t.deliver(old)
    const record = [...t.store.licenses.values()][0]
    expect(record.status).toBe('active')
    expect((await refresh()).status).toBe(200)
  })

  it('知らない契約の知らせ・関係のない知らせは、何もしない', async () => {
    const t = setup()
    const body = JSON.stringify({ id: 'fevt_1', at: t.now(), type: 'refunded', subscription: 'fsub_unknown' })
    expect(await t.call('/v1/webhook/fake', body, { headers: { 'fake-signature': signatureHeader(SECRET, t.now(), body) } })).toEqual({ status: 200, body: {} })
    const other = JSON.stringify({ id: 'fevt_2', at: t.now(), type: 'something.else', subscription: 'fsub_x' })
    expect(await t.call('/v1/webhook/fake', other, { headers: { 'fake-signature': signatureHeader(SECRET, t.now(), other) } })).toEqual({ status: 200, body: {} })
    expect(t.store.licenses.size).toBe(0)
  })
})

describe('知らせの署名と、使い回し', () => {
  async function paidWebhook() {
    const t = setup()
    const claimSecret = 'app-made-random-secret-0002'
    const checkout = await t.call('/v1/checkout', { plan: 'dev', claim: sha256Hex(claimSecret) })
    const webhook = t.fake.pay(String(checkout.body.url).split('/').at(-1)!)!
    return { t, webhook, claimSecret }
  }

  it('署名が正しければ、受け付ける', async () => {
    const { t, webhook } = await paidWebhook()
    expect(await t.deliver(webhook)).toEqual({ status: 200, body: {} })
    expect(t.store.licenses.size).toBe(1)
  })

  it('署名が無い・違う・本文が書き換えられている → 401。ライセンスは、できない', async () => {
    const { t, webhook } = await paidWebhook()
    const header = webhook.headers['fake-signature']
    const ts = t.now()
    const cases: [string, Record<string, string>][] = [
      [webhook.body, {}],
      [webhook.body, { 'fake-signature': header.replace(/h1=[0-9a-f]{8}/, 'h1=00000000') }],
      [webhook.body, { 'fake-signature': signatureHeader('wrong-secret', ts, webhook.body) }],
      [webhook.body.replace('"dev"', '"team"'), { 'fake-signature': header }],
      [webhook.body + ' ', { 'fake-signature': header }],
      [webhook.body, { 'fake-signature': 'ts=' + ts }],
      [webhook.body, { 'fake-signature': 'h1=' + header.split('h1=')[1] }],
      [webhook.body, { 'paddle-signature': header }],
    ]
    for (const [body, headers] of cases) expect(await t.call('/v1/webhook/fake', body, { headers })).toEqual({ status: 401, body: { error: 'bad_signature' } })
    expect(t.store.licenses.size).toBe(0)
  })

  it('時刻が 5 分より古い（または先の）知らせは、受け付けない', async () => {
    const { t, webhook } = await paidWebhook()
    t.advance(301)
    expect((await t.deliver(webhook)).status).toBe(401)
    t.advance(-602)
    expect((await t.deliver(webhook)).status).toBe(401)
    t.advance(301 + 299)
    expect((await t.deliver(webhook)).status).toBe(200)
  })

  it('同じ知らせは、2回処理しない', async () => {
    const t = setup()
    const bought = await t.buy()
    await t.call('/v1/activate', { licenseKey: bought.licenseKey, device: DEVICE })
    const renewal = t.fake.notify('renewed', bought.subscription)!
    await t.deliver(renewal)
    await t.deliver(t.fake.notify('refunded', bought.subscription))
    // 止めたあとに、前の「更新された」を、もう一度送りつけても、戻らない
    expect(await t.deliver(renewal)).toEqual({ status: 200, body: {} })
    expect(t.logs.some((log) => log.event === 'webhook_repeated')).toBe(true)
    expect((await t.call('/v1/refresh', { licenseKey: bought.licenseKey, device: DEVICE })).body).toEqual({ error: 'not_found' })
    // 最初の「支払いが済んだ」を、もう一度送りつけても、ライセンスは増えない
    expect(t.store.licenses.size).toBe(1)
  })

  it('処理に失敗したときは、控えを消す（送り直しを、受け付けられるように）', async () => {
    const { t, webhook } = await paidWebhook()
    const createPaid = t.store.createPaid.bind(t.store)
    t.store.createPaid = async () => {
      throw new Error('保存先が、落ちている')
    }
    expect((await t.deliver(webhook)).status).toBe(500)
    t.store.createPaid = createPaid
    expect((await t.deliver(webhook)).status).toBe(200)
    expect(t.store.licenses.size).toBe(1)
    // エラーの文は、記録に出ない
    expect(JSON.stringify(t.logs)).not.toContain('落ちている')
  })
})

describe('回数の制限', () => {
  it('同じ IP アドレスからの activate・refresh・claim・trial は、合わせて1分に 20 回まで。超えたら 429', async () => {
    const t = setup()
    const names = ['activate', 'refresh', 'claim', 'trial']
    for (let n = 0; n < 20; n++) expect((await t.call('/v1/' + names[n % 4], { licenseKey: newLicenseKey(), device: DEVICE, claimSecret: 'guess-number-' + n + '-xxxx' }, { ip: IP })).status).not.toBe(429)
    for (const name of names) expect(await t.call('/v1/' + name, {}, { ip: IP })).toEqual({ status: 429, body: { error: 'rate_limited' } })
    // ほかの IP アドレスは、関係ない。1分たてば、また受け付ける
    expect((await t.call('/v1/activate', { licenseKey: newLicenseKey(), device: DEVICE })).status).toBe(404)
    t.advance(60)
    expect((await t.call('/v1/activate', { licenseKey: newLicenseKey(), device: DEVICE }, { ip: IP })).status).toBe(404)
  })

  it('知らせ（webhook）と、プランの一覧は、数えない', async () => {
    const t = setup()
    for (let n = 0; n < 25; n++) expect((await t.call('/v1/webhook/fake', '{}', { ip: IP })).status).toBe(401)
    for (let n = 0; n < 25; n++) expect((await t.call('/v1/plans', '', { ip: IP, method: 'GET' })).status).toBe(200)
  })
})
