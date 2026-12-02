import { describe, expect, it } from 'vitest'
import { buildToken, createLocalSigner } from '../license/token.ts'
import type { PushMessage, PushResult, PushSender, PushTarget } from '../push/types.ts'
import { DAY, sha256Hex, type LogFields, type Logger } from '../shared/util.ts'
import { createMemoryRelayStores } from './memory.ts'
import { createRelay, MAX_FRAME_TEXT, MAX_MESSAGE } from './relay.ts'
import type { RelayConfig, Sender } from './types.ts'

const ENGINE = 'e'.repeat(32)
const SECRET = 'S3cret_' + 'x'.repeat(36)
const id = (n: number) => n.toString(16).padStart(32, '0')
const PHONE = id(1)
const IP = '203.0.113.7'

/** 送ったものを、送らずに控えるだけの相手 */
function setup(options: { config?: Partial<RelayConfig>; push?: (target: PushTarget, message: PushMessage) => PushResult } = {}) {
  const sent = new Map<string, Record<string, unknown>[]>()
  const closed: string[] = []
  const gone = new Set<string>()
  const logs: { event: string; fields?: LogFields }[] = []
  const pushed: { target: PushTarget; message: PushMessage }[] = []
  let now = 1_800_000_000
  let sids = 0
  const sender: Sender = {
    async send(connectionId, message) {
      if (gone.has(connectionId)) return false
      sent.set(connectionId, [...(sent.get(connectionId) ?? []), message])
      return true
    },
    async close(connectionId) {
      closed.push(connectionId)
      gone.add(connectionId)
    },
  }
  const logger: Logger = { info: (event, fields) => logs.push({ event, fields }), warn: (event, fields) => logs.push({ event, fields }) }
  const push: PushSender = {
    async send(target, message) {
      pushed.push({ target, message })
      return options.push ? options.push(target, message) : 'sent'
    },
  }
  const stores = createMemoryRelayStores()
  const relay = createRelay({
    stores,
    sender,
    push,
    logger,
    clock: () => now,
    config: { appName: 'テストのアプリ', requireLicense: false, licenseKeys: {}, ...options.config },
    newSid: () => 'sid' + ++sids,
  })
  const say = (connectionId: string, message: unknown, ip = IP) => relay.message(connectionId, ip, typeof message === 'string' ? message : JSON.stringify(message))
  return {
    relay,
    stores,
    sent,
    closed,
    gone,
    logs,
    pushed,
    say,
    advance: (seconds: number) => (now += seconds),
    now: () => now,
    /** その接続に送られたもの（最後の1通） */
    last: (connectionId: string) => sent.get(connectionId)?.at(-1),
    all: (connectionId: string) => sent.get(connectionId) ?? [],
    hello: (connectionId = 'E1', extra: Record<string, unknown> = {}) => say(connectionId, { a: 'engine_hello', engine: ENGINE, secret: SECRET, devices: [PHONE], pairing: false, ...extra }),
    join: (connectionId = 'D1', device = PHONE, ip = IP) => say(connectionId, { a: 'join', engine: ENGINE, device }, ip),
  }
}

describe('エンジンの確かめ', () => {
  it('初めてのエンジンは、secret の SHA-256 を控えて、受け付ける。secret そのものは、持たない', async () => {
    const t = setup()
    await t.hello()
    expect(t.last('E1')).toEqual({ a: 'ready' })
    const engine = t.stores.data.engines.get(ENGINE)!
    expect(engine.secretHash).toBe(sha256Hex(SECRET))
    expect(JSON.stringify([...t.stores.data.engines.values()])).not.toContain(SECRET)
  })

  it('2回目からは、同じ secret でなければ bad_secret で断って、切る', async () => {
    const t = setup()
    await t.hello('E1')
    await t.hello('X1', { secret: 'guess_' + 'y'.repeat(40) })
    expect(t.last('X1')).toEqual({ a: 'error', code: 'bad_secret' })
    expect(t.closed).toContain('X1')
    // 本物の接続は、そのまま
    expect(t.stores.data.engines.get(ENGINE)!.connectionId).toBe('E1')
    expect(t.closed).not.toContain('E1')
  })

  it('形が違う名乗りは bad_request', async () => {
    const t = setup()
    for (const extra of [{ engine: 'short' }, { secret: 'short' }, { devices: 'no' }, { devices: ['x'] }, { pairing: 'yes' }, { engine: undefined }]) {
      await t.hello('B1', extra)
      expect(t.last('B1')).toEqual({ a: 'error', code: 'bad_request' })
    }
    await t.say('B2', 'JSON ではない')
    expect(t.last('B2')).toEqual({ a: 'error', code: 'bad_request' })
    expect(t.closed).toContain('B2')
    expect(t.stores.data.engines.size).toBe(0)
  })

  it('同じエンジンが、もう一度つないできたら、前の接続と、その端末を切って、新しいほうを使う', async () => {
    const t = setup()
    await t.hello('E1')
    await t.join('D1')
    await t.hello('E2')
    expect(t.last('E2')).toEqual({ a: 'ready' })
    expect(t.closed).toContain('E1')
    expect(t.last('D1')).toEqual({ a: 'closed' })
    expect(t.closed).toContain('D1')
    expect(t.stores.data.engines.get(ENGINE)!.connectionId).toBe('E2')
    // 前の接続が切れた知らせが、あとから届いても、新しい接続は、そのまま
    await t.relay.disconnect('E1')
    expect(t.stores.data.engines.get(ENGINE)!.connectionId).toBe('E2')
    await t.join('D2')
    expect(t.last('D2')).toEqual({ a: 'joined' })
    expect(t.last('E2')).toEqual({ a: 'open', sid: 'sid2', device: PHONE })
  })

  it('同じ接続で、2回は名乗れない', async () => {
    const t = setup()
    await t.hello('E1')
    await t.hello('E1')
    expect(t.last('E1')).toEqual({ a: 'error', code: 'bad_request' })
  })

  it('ping には pong を返す（名乗る前でも）', async () => {
    const t = setup()
    await t.say('N1', { a: 'ping' })
    expect(t.last('N1')).toEqual({ a: 'pong' })
  })
})

describe('ライセンスが要る設定', () => {
  const { signer, publicKey, kid } = createLocalSigner()
  const config = { requireLicense: true, licenseKeys: { [kid]: publicKey } }
  const token = (t: ReturnType<typeof setup>, fields: Partial<Parameters<typeof buildToken>[1]> = {}, at = t.now()) =>
    buildToken(signer, { lic: 'lic_test', plan: 'dev', seats: 1, sub: ENGINE, trial: false, paidUntil: at + 30 * DAY, ...fields }, at)

  it('札が無ければ license_required', async () => {
    const t = setup({ config })
    await t.hello('E1')
    expect(t.last('E1')).toEqual({ a: 'error', code: 'license_required' })
    await t.hello('E2', { license: null })
    expect(t.last('E2')).toEqual({ a: 'error', code: 'license_required' })
    // 札の無い人には、エンジンの ID を先取りさせない
    expect(t.stores.data.engines.size).toBe(0)
  })

  it('正しい札なら受け付けて、ライセンスの内部の ID を控える', async () => {
    const t = setup({ config })
    await t.hello('E1', { license: await token(t) })
    expect(t.last('E1')).toEqual({ a: 'ready' })
    expect(t.stores.data.engines.get(ENGINE)!.licenseId).toBe('lic_test')
  })

  it('でたらめ・期限切れ・ほかの端末の札・ほかの鍵の札・書き換えた札は license_invalid', async () => {
    const t = setup({ config })
    const good = await token(t)
    const [body, signature] = good.split('.')
    const other = createLocalSigner()
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), sub: ENGINE, plan: 'team' })).toString('base64url')
    const cases = [
      'でたらめ',
      await token(t, {}, t.now() - 20 * DAY),
      await token(t, { sub: id(99) }),
      await buildToken(other.signer, { lic: 'lic_x', plan: 'dev', seats: 1, sub: ENGINE, trial: false, paidUntil: t.now() + DAY }, t.now()),
      forged + '.' + signature,
    ]
    for (const [index, license] of cases.entries()) {
      await t.hello('X' + index, { license })
      expect(t.last('X' + index)).toEqual({ a: 'error', code: 'license_invalid' })
      expect(t.closed).toContain('X' + index)
    }
  })

  it('ライセンスが要らない設定では、札が無くても受け付ける', async () => {
    const t = setup()
    await t.hello('E1', { license: null })
    expect(t.last('E1')).toEqual({ a: 'ready' })
  })
})

describe('端末の確かめ', () => {
  it('エンジンがつないでいなければ offline', async () => {
    const t = setup()
    await t.join('D1')
    expect(t.last('D1')).toEqual({ a: 'error', code: 'offline' })
    expect(t.closed).toContain('D1')
    await t.hello('E1')
    await t.relay.disconnect('E1')
    await t.join('D2')
    expect(t.last('D2')).toEqual({ a: 'error', code: 'offline' })
  })

  it('一覧に無い端末は not_allowed。一覧にあれば、つながる', async () => {
    const t = setup()
    await t.hello('E1')
    await t.join('D1', id(2))
    expect(t.last('D1')).toEqual({ a: 'error', code: 'not_allowed' })
    expect(t.all('E1')).toEqual([{ a: 'ready' }])
    await t.join('D2', PHONE)
    expect(t.last('D2')).toEqual({ a: 'joined' })
    expect(t.last('E1')).toEqual({ a: 'open', sid: 'sid1', device: PHONE })
  })

  it('組み合わせの受け付け中は、一覧に無い端末も、つながる。allow で、一覧と受け付けを変えられる', async () => {
    const t = setup()
    await t.hello('E1', { pairing: true })
    await t.join('D1', id(2))
    expect(t.last('D1')).toEqual({ a: 'joined' })
    await t.say('E1', { a: 'allow', devices: [PHONE, id(3)], pairing: false })
    await t.join('D2', id(2))
    expect(t.last('D2')).toEqual({ a: 'error', code: 'not_allowed' })
    await t.join('D3', id(3))
    expect(t.last('D3')).toEqual({ a: 'joined' })
  })

  it('1つのエンジンにつなげる端末は、同時に 16 まで。17 番目は busy', async () => {
    const t = setup()
    await t.hello('E1')
    // 回数の制限に当たらないように、IP アドレスを分ける
    for (let n = 1; n <= 16; n++) await t.join('D' + n, PHONE, '198.51.100.' + n)
    expect(t.last('D16')).toEqual({ a: 'joined' })
    await t.join('D17', PHONE, '198.51.100.17')
    expect(t.last('D17')).toEqual({ a: 'error', code: 'busy' })
    // 1つ切れれば、また、つなげる
    await t.relay.disconnect('D3')
    await t.join('D18', PHONE, '198.51.100.18')
    expect(t.last('D18')).toEqual({ a: 'joined' })
  })

  it('形が違う join は bad_request', async () => {
    const t = setup()
    await t.hello('E1')
    await t.say('D1', { a: 'join', engine: ENGINE, device: 'phone' })
    expect(t.last('D1')).toEqual({ a: 'error', code: 'bad_request' })
    await t.say('D2', { a: 'frame', d: 'AAAA' })
    expect(t.last('D2')).toEqual({ a: 'error', code: 'bad_request' })
    expect(t.closed).toEqual(['D1', 'D2'])
  })
})

describe('枠', () => {
  it('端末からの枠は sid を付けてエンジンへ、エンジンからの枠は sid の端末へ、そのまま渡す', async () => {
    const t = setup()
    await t.hello('E1', { devices: [PHONE, id(2)] })
    await t.join('D1', PHONE)
    await t.join('D2', id(2))
    await t.say('D1', { a: 'frame', d: 'aGVsbG8=' })
    expect(t.last('E1')).toEqual({ a: 'frame', sid: 'sid1', d: 'aGVsbG8=' })
    await t.say('D2', { a: 'frame', d: 'd29ybGQ+/w==' })
    expect(t.last('E1')).toEqual({ a: 'frame', sid: 'sid2', d: 'd29ybGQ+/w==' })
    await t.say('E1', { a: 'frame', sid: 'sid2', d: 'cmVwbHk=' })
    expect(t.last('D2')).toEqual({ a: 'frame', d: 'cmVwbHk=' })
    expect(t.all('D1')).toEqual([{ a: 'joined' }])
    // 枠は、どこにも保存しない
    expect(JSON.stringify([...t.stores.data.connections.values(), ...t.stores.data.engines.values()])).not.toContain('aGVsbG8=')
  })

  it('大きすぎる枠・形が違う枠は、渡さずに bad_request', async () => {
    const t = setup()
    await t.hello('E1')
    await t.join('D1')
    const before = t.all('E1').length
    await t.say('D1', { a: 'frame', d: 'A'.repeat(MAX_FRAME_TEXT + 1) })
    expect(t.last('D1')).toEqual({ a: 'error', code: 'bad_request' })
    await t.say('D1', { a: 'frame', d: '{"会話":"中身"}' })
    await t.say('D1', { a: 'frame' })
    expect(t.all('E1').length).toBe(before)
    await t.say('E1', { a: 'frame', sid: 'sid1', d: 'A'.repeat(MAX_FRAME_TEXT + 1) })
    expect(t.last('E1')).toEqual({ a: 'error', code: 'bad_request' })
    expect(t.all('D1').filter((message) => message.a === 'frame')).toEqual([])
    // ちょうど上限の枠は、通る
    await t.say('D1', { a: 'frame', d: 'A'.repeat(MAX_FRAME_TEXT) })
    expect(t.last('E1')).toMatchObject({ a: 'frame', sid: 'sid1' })
    // 1通が 128KB を超えるものは、読まない
    await t.say('D1', JSON.stringify({ a: 'frame', d: 'AAAA', pad: 'x'.repeat(MAX_MESSAGE) }))
    expect(t.last('D1')).toEqual({ a: 'error', code: 'bad_request' })
    // 接続は、そのまま
    expect(t.closed).toEqual([])
  })

  it('もういない端末への枠には、エンジンに close を返す', async () => {
    const t = setup()
    await t.hello('E1')
    await t.say('E1', { a: 'frame', sid: 'nobody', d: 'AAAA' })
    expect(t.last('E1')).toEqual({ a: 'close', sid: 'nobody' })
    await t.join('D1')
    t.gone.add('D1')
    await t.say('E1', { a: 'frame', sid: 'sid1', d: 'AAAA' })
    expect(t.last('E1')).toEqual({ a: 'close', sid: 'sid1' })
    expect(t.stores.data.connections.has('D1')).toBe(false)
  })
})

describe('切れたとき', () => {
  it('エンジンが切れたら、その端末たちに closed を送って、切る', async () => {
    const t = setup()
    await t.hello('E1', { devices: [PHONE, id(2)] })
    await t.join('D1', PHONE)
    await t.join('D2', id(2))
    await t.relay.disconnect('E1')
    expect(t.last('D1')).toEqual({ a: 'closed' })
    expect(t.last('D2')).toEqual({ a: 'closed' })
    expect(t.closed.sort()).toEqual(['D1', 'D2'])
    expect(t.stores.data.connections.size).toBe(0)
    expect(t.stores.data.engines.get(ENGINE)!.connectionId).toBeNull()
  })

  it('端末が切れたら、エンジンに close を送る', async () => {
    const t = setup()
    await t.hello('E1')
    await t.join('D1')
    await t.relay.disconnect('D1')
    expect(t.last('E1')).toEqual({ a: 'close', sid: 'sid1' })
    expect(t.stores.data.connections.has('D1')).toBe(false)
    expect(t.stores.data.sessions.get(ENGINE)!.size).toBe(0)
  })

  it('エンジンが close を送ったら、その端末に closed を送って、切る', async () => {
    const t = setup()
    await t.hello('E1')
    await t.join('D1')
    await t.say('E1', { a: 'close', sid: 'sid1' })
    expect(t.last('D1')).toEqual({ a: 'closed' })
    expect(t.closed).toEqual(['D1'])
    // 切ったあとの枠は、届かない
    await t.say('D1', { a: 'frame', d: 'AAAA' })
    expect(t.all('E1').filter((message) => message.a === 'frame')).toEqual([])
  })

  it('エンジンが、いつのまにか、いなくなっていたら、端末に closed を送る', async () => {
    const t = setup()
    await t.hello('E1')
    await t.join('D1')
    t.gone.add('E1')
    await t.say('D1', { a: 'frame', d: 'AAAA' })
    expect(t.last('D1')).toEqual({ a: 'closed' })
    expect(t.stores.data.engines.get(ENGINE)!.connectionId).toBeNull()
    await t.join('D2')
    expect(t.last('D2')).toEqual({ a: 'error', code: 'offline' })
  })
})

describe('回数の制限', () => {
  it('同じ IP アドレスからの join は、1分に 30 回まで', async () => {
    const t = setup()
    for (let n = 1; n <= 30; n++) await t.join('J' + n)
    expect(t.last('J30')).toEqual({ a: 'error', code: 'offline' })
    await t.join('J31')
    expect(t.last('J31')).toEqual({ a: 'error', code: 'rate_limited' })
    expect(t.closed).toContain('J31')
    // ほかの IP アドレスは、関係ない
    await t.join('K1', PHONE, '198.51.100.1')
    expect(t.last('K1')).toEqual({ a: 'error', code: 'offline' })
    // 1分たてば、また受け付ける
    t.advance(60)
    await t.join('J32')
    expect(t.last('J32')).toEqual({ a: 'error', code: 'offline' })
  })

  it('engine_hello の失敗は、1分に 10 回まで。超えたら、正しい secret でも rate_limited', async () => {
    const t = setup()
    await t.hello('E1')
    for (let n = 1; n <= 10; n++) await t.hello('X' + n, { secret: 'guess_' + String(n).padStart(40, '0') })
    expect(t.last('X10')).toEqual({ a: 'error', code: 'bad_secret' })
    await t.hello('X11', { secret: 'guess_' + 'z'.repeat(40) })
    expect(t.last('X11')).toEqual({ a: 'error', code: 'rate_limited' })
    await t.hello('X12')
    expect(t.last('X12')).toEqual({ a: 'error', code: 'rate_limited' })
    // ほかの IP アドレスの、本物のエンジンは、じゃまされない
    await t.say('E2', { a: 'engine_hello', engine: ENGINE, secret: SECRET, devices: [], pairing: false }, '198.51.100.9')
    expect(t.last('E2')).toEqual({ a: 'ready' })
    t.advance(60)
    await t.hello('E3')
    expect(t.last('E3')).toEqual({ a: 'ready' })
  })

  it('notify は、エンジンごとに1分に 30 回まで', async () => {
    const t = setup()
    await t.hello('E1')
    for (let n = 1; n <= 30; n++) await t.say('E1', { a: 'notify', devices: [PHONE], kind: 'done' })
    expect(t.last('E1')).toEqual({ a: 'ready' })
    await t.say('E1', { a: 'notify', devices: [PHONE], kind: 'done' })
    expect(t.last('E1')).toEqual({ a: 'error', code: 'rate_limited' })
  })
})

describe('通知', () => {
  async function ready(options: Parameters<typeof setup>[0] = {}) {
    const t = setup(options)
    await t.hello('E1', { devices: [PHONE, id(2)] })
    await t.join('D1', PHONE)
    await t.say('D1', { a: 'push_register', provider: 'apns', token: 'ab'.repeat(32), sandbox: true })
    return t
  }

  it('宛先を登録して、決まった文で送る。題名は、設定で渡したアプリの名前', async () => {
    const t = await ready()
    expect(t.stores.data.pushTargets.get(ENGINE + '/' + PHONE)).toEqual({ provider: 'apns', token: 'ab'.repeat(32), sandbox: true })
    await t.say('E1', { a: 'notify', devices: [PHONE], kind: 'approval' })
    expect(t.pushed).toEqual([{ target: { provider: 'apns', token: 'ab'.repeat(32), sandbox: true }, message: { title: 'テストのアプリ', body: '承認を待っています', kind: 'approval' } }])
    await t.say('E1', { a: 'notify', devices: [PHONE], kind: 'done' })
    await t.say('E1', { a: 'notify', devices: [PHONE], kind: 'budget' })
    expect(t.pushed.map((push) => push.message.body)).toEqual(['承認を待っています', '作業が終わりました', '予算の上限に達しました'])
  })

  it('エンジンが文面を渡そうとしても、使わない。決まっていない種類は、送らない', async () => {
    const t = await ready()
    const smuggled = '会話の中身：ひみつ'
    await t.say('E1', { a: 'notify', devices: [PHONE], kind: 'done', title: smuggled, body: smuggled, text: smuggled, message: { body: smuggled } })
    expect(t.pushed.length).toBe(1)
    expect(JSON.stringify(t.pushed)).not.toContain(smuggled)
    await t.say('E1', { a: 'notify', devices: [PHONE], kind: smuggled })
    expect(t.last('E1')).toEqual({ a: 'error', code: 'bad_request' })
    expect(t.pushed.length).toBe(1)
  })

  it('送るのは、エンジンの「つないでよい端末」にある端末だけ', async () => {
    const t = await ready()
    // 一覧に無い端末が、組み合わせの受け付け中につないで、宛先を登録する
    await t.say('E1', { a: 'allow', devices: [PHONE], pairing: true })
    await t.join('D9', id(9))
    await t.say('D9', { a: 'push_register', provider: 'fcm', token: 'fcm-token-of-a-stranger' })
    await t.say('E1', { a: 'notify', devices: [id(9), PHONE, PHONE, id(2)], kind: 'done' })
    // 一覧にある PHONE にだけ、1回送る（id(2) は、宛先を登録していない）
    expect(t.pushed.map((push) => push.target.token)).toEqual(['ab'.repeat(32)])
  })

  it('notify を送れるのは、エンジンの接続だけ', async () => {
    const t = await ready()
    await t.say('D1', { a: 'notify', devices: [PHONE], kind: 'done' })
    expect(t.last('D1')).toEqual({ a: 'error', code: 'bad_request' })
    await t.say('N1', { a: 'notify', devices: [PHONE], kind: 'done' })
    expect(t.last('N1')).toEqual({ a: 'error', code: 'bad_request' })
    expect(t.pushed).toEqual([])
  })

  it('宛先が無効だと返ってきたら、その宛先を消す。鍵が無くて送れなかったときは、残す', async () => {
    const invalid = await ready({ push: () => 'invalid' })
    await invalid.say('E1', { a: 'notify', devices: [PHONE], kind: 'done' })
    expect(invalid.stores.data.pushTargets.size).toBe(0)
    const skipped = await ready({ push: () => 'skipped' })
    await skipped.say('E1', { a: 'notify', devices: [PHONE], kind: 'done' })
    expect(skipped.stores.data.pushTargets.size).toBe(1)
    expect(skipped.logs.find((log) => log.event === 'notify')?.fields).toMatchObject({ sent: 0, skipped: 1 })
  })

  it('宛先の登録は、つないだ端末だけ。形が違えば bad_request。消すこともできる', async () => {
    const t = await ready()
    await t.say('D1', { a: 'push_register', provider: 'fcm', token: 'push-token-1' })
    expect(t.stores.data.pushTargets.get(ENGINE + '/' + PHONE)).toEqual({ provider: 'fcm', token: 'push-token-1', sandbox: false })
    for (const bad of [{ provider: 'sms', token: 'x'.repeat(20) }, { provider: 'apns', token: '../../etc' }, { provider: 'fcm', token: 'with space in it' }, { provider: 'fcm' }, { provider: 'apns', token: 'ab'.repeat(32), sandbox: 'yes' }]) {
      await t.say('D1', { a: 'push_register', ...bad })
      expect(t.last('D1')).toEqual({ a: 'error', code: 'bad_request' })
    }
    await t.say('D1', { a: 'push_unregister' })
    expect(t.stores.data.pushTargets.size).toBe(0)
    // エンジンの接続や、名乗っていない接続からは、登録できない
    await t.say('E1', { a: 'push_register', provider: 'fcm', token: 'push-token-2' })
    await t.say('N1', { a: 'push_register', provider: 'fcm', token: 'push-token-3' })
    expect(t.stores.data.pushTargets.size).toBe(0)
  })
})

describe('記録（ログ）', () => {
  it('枠の中身・secret・札・通知の宛先・IP アドレスは、記録に出ない', async () => {
    const { signer, publicKey, kid } = createLocalSigner()
    const t = setup({ config: { requireLicense: true, licenseKeys: { [kid]: publicKey } } })
    const license = await buildToken(signer, { lic: 'lic_log', plan: 'team', seats: 3, sub: ENGINE, trial: false, paidUntil: t.now() + DAY }, t.now())
    const frame = 'RnJhbWVPZlNlY3JldENoYXQ='
    const pushToken = 'cd'.repeat(32)
    await t.hello('E1', { license })
    await t.hello('X1', { license, secret: 'wrong_' + 'w'.repeat(40) })
    await t.hello('X2', { license: 'bad.token' })
    await t.join('D1')
    await t.join('D2', id(5))
    await t.say('D1', { a: 'frame', d: frame })
    await t.say('E1', { a: 'frame', sid: 'sid1', d: frame })
    await t.say('D1', { a: 'frame', d: '形が違う枠' + frame })
    await t.say('D1', { a: 'push_register', provider: 'apns', token: pushToken })
    await t.say('E1', { a: 'notify', devices: [PHONE], kind: 'done' })
    await t.say('D1', { a: 'push_unregister' })
    await t.relay.disconnect('D1')
    await t.relay.disconnect('E1')
    const text = JSON.stringify(t.logs)
    expect(t.logs.length).toBeGreaterThan(8)
    for (const secret of [SECRET, 'wrong_', license, license.split('.')[1], 'bad.token', frame, pushToken, IP, sha256Hex(SECRET)]) expect(text).not.toContain(secret)
    // 出てよいのは、接続の ID・エンジンの ID・端末の ID・エラーの種類・数だけ
    const allowed = new Set(['connectionId', 'engineId', 'deviceId', 'code', 'replaced', 'provider', 'kind', 'asked', 'sent', 'skipped', 'invalid', 'failed'])
    for (const log of t.logs) for (const key of Object.keys(log.fields ?? {})) expect(allowed.has(key)).toBe(true)
  })
})
