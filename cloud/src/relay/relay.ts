// 中継の中身（docs/design/cloud-api.md の 1）。
// エンジンと端末のあいだで、暗号化された「枠」を、そのまま渡す。中身は、開けない・保存しない・記録に出さない。
// ここは、決まりだけ。保存・送信・通知・時刻は、外から渡す（AWS の SDK は、ここでは使わない）。
// 記録（ログ）に出すのは、接続の ID・エンジンの ID・端末の ID・エラーの種類だけ。
import { randomBytes } from 'node:crypto'
import { verifyToken } from '../license/token.ts'
import { isNotifyKind, NOTIFY_TEXT, type PushSender, type PushTarget } from '../push/types.ts'
import { countNow, countUp, parseObject, rateKey, sameText, sha256Hex, type Clock, type Logger } from '../shared/util.ts'
import type { ConnectionRecord, RelayConfig, RelayStores, Sender } from './types.ts'

/** 1つのエンジンにつなげる端末の接続は、同時に 16 まで */
export const MAX_DEVICE_SESSIONS = 16
/** 1通は 128KB まで（API Gateway の上限と同じ） */
export const MAX_MESSAGE = 128 * 1024
/** 枠（`d`）は 30,000 文字まで */
export const MAX_FRAME_TEXT = 30_000
/** つないでよい端末の一覧の、長さの上限 */
export const MAX_ALLOWED_DEVICES = 256
/** 1回の `notify` で頼める端末の数 */
export const MAX_NOTIFY_DEVICES = 64
/** 回数の制限（1分あたり） */
export const JOIN_LIMIT = 30
export const HELLO_FAIL_LIMIT = 10
export const NOTIFY_LIMIT = 30

export interface RelayDeps {
  stores: RelayStores
  sender: Sender
  push: PushSender
  clock: Clock
  logger: Logger
  config: RelayConfig
  /** 端末の接続に付ける短い名前（英数字、16文字以内）を作る。テストで差し替えられる */
  newSid?: () => string
}

const isId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
const isIdList = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max && value.every(isId)
// 32バイトの乱数を base64url にすると 43 文字。短すぎるもの（推し量れるもの）は、受け付けない
const isSecret = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_+/=-]{32,256}$/.test(value)
const isSid = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9]{1,16}$/.test(value)
const isFrame = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_FRAME_TEXT && /^[A-Za-z0-9+/_=-]+$/.test(value)

function pushTarget(message: Record<string, unknown>): PushTarget | null {
  const { provider, token } = message
  const sandbox = message.sandbox === undefined ? false : message.sandbox
  if (typeof token !== 'string' || typeof sandbox !== 'boolean') return null
  // APNs のトークンは 16進。FCM のトークンは、空白を含まない英数字と記号
  if (provider === 'apns' && /^[0-9a-fA-F]{16,400}$/.test(token)) return { provider, token, sandbox }
  if (provider === 'fcm' && /^[\x21-\x7e]{8,4096}$/.test(token)) return { provider, token, sandbox: false }
  return null
}

export type Relay = ReturnType<typeof createRelay>

export function createRelay(deps: RelayDeps) {
  const { stores, sender, logger, clock, config } = deps
  const newSid = deps.newSid ?? (() => randomBytes(8).toString('hex'))

  const error = (connectionId: string, code: string) => sender.send(connectionId, { a: 'error', code })

  /** 名乗り（engine_hello・join）を断る。エラーを返して、接続を切る */
  async function refuse(connectionId: string, code: string): Promise<void> {
    await error(connectionId, code)
    await sender.close(connectionId)
  }

  /** 端末の接続を1つ、片づける。`tell` が真なら、端末に `closed` を送ってから切る */
  async function dropSession(engineId: string, sid: string, connectionId: string, tell: boolean): Promise<void> {
    await stores.sessions.remove(engineId, sid)
    await stores.connections.remove(connectionId)
    if (tell) {
      await sender.send(connectionId, { a: 'closed' })
      await sender.close(connectionId)
    }
  }

  /** そのエンジンの端末の接続を、全部切る（エンジンが切れた・つなぎ直した） */
  async function dropAllSessions(engineId: string): Promise<void> {
    const sessions = await stores.sessions.list(engineId)
    await Promise.all(sessions.map((session) => dropSession(engineId, session.sid, session.connectionId, true)))
  }

  /** エンジンの接続が、もう無いと分かったとき */
  async function engineGone(engineId: string, engineConnection: string): Promise<void> {
    await stores.connections.remove(engineConnection)
    if (await stores.engines.detach(engineId, engineConnection)) await dropAllSessions(engineId)
  }

  async function engineHello(connectionId: string, ip: string, message: Record<string, unknown>): Promise<void> {
    const now = clock()
    const failKey = rateKey('hello_fail', ip)
    if ((await countNow(stores.counters, failKey, now)) >= HELLO_FAIL_LIMIT) return refuse(connectionId, 'rate_limited')
    const engineId = isId(message.engine) ? message.engine : undefined
    const failed = async (code: string) => {
      await countUp(stores.counters, failKey, now)
      logger.warn('engine_refused', { connectionId, engineId, code })
      await refuse(connectionId, code)
    }
    const { secret, devices } = message
    const pairing = message.pairing
    if (!engineId || !isSecret(secret) || !isIdList(devices, MAX_ALLOWED_DEVICES) || typeof pairing !== 'boolean') return failed('bad_request')

    // ライセンス。札は、署名が正しく・期限内で・sub がこのエンジンの ID と同じ、のときだけ正しい
    // （secret を控える前に確かめる。札の無い人に、エンジンの ID を先取りさせないため）
    const token = typeof message.license === 'string' ? message.license : null
    if (config.requireLicense && !token) return failed('license_required')
    const payload = token ? verifyToken(token, config.licenseKeys, now) : null
    const licensed = payload !== null && payload.sub === engineId
    if (config.requireLicense && !licensed) return failed('license_invalid')

    // 初めて見るエンジンなら、secret の SHA-256 を控える。2回目からは、同じ secret でなければ断る
    const secretHash = sha256Hex(secret)
    const engine = await stores.engines.claim(engineId, secretHash, now)
    if (!sameText(engine.secretHash, secretHash)) return failed('bad_secret')

    const previous = await stores.engines.attach(engineId, { connectionId, devices, pairing, licenseId: licensed ? payload.lic : null }, now)
    await stores.connections.put({ connectionId, role: 'engine', engineId, deviceId: null, sid: null, peer: null }, now)
    // 同じエンジンが、つなぎ直してきた：前の接続と、そこにつながっていた端末を切る（端末は、つなぎ直す）
    await dropAllSessions(engineId)
    if (previous && previous !== connectionId) {
      await stores.connections.remove(previous)
      await sender.close(previous)
    }
    await sender.send(connectionId, { a: 'ready' })
    logger.info('engine_ready', { connectionId, engineId, replaced: previous !== null && previous !== connectionId })
  }

  async function join(connectionId: string, ip: string, message: Record<string, unknown>): Promise<void> {
    const now = clock()
    if ((await countUp(stores.counters, rateKey('join', ip), now)) > JOIN_LIMIT) return refuse(connectionId, 'rate_limited')
    const { engine: engineId, device: deviceId } = message
    if (!isId(engineId) || !isId(deviceId)) return refuse(connectionId, 'bad_request')
    const refused = async (code: string) => {
      logger.info('join_refused', { connectionId, engineId, deviceId, code })
      await refuse(connectionId, code)
    }
    const engine = await stores.engines.get(engineId)
    if (!engine || !engine.connectionId) return refused('offline')
    if (!engine.devices.includes(deviceId) && !engine.pairing) return refused('not_allowed')
    const sid = newSid()
    if (!(await stores.sessions.add(engineId, { sid, connectionId, deviceId }, MAX_DEVICE_SESSIONS, now))) return refused('busy')
    await stores.connections.put({ connectionId, role: 'device', engineId, deviceId, sid, peer: engine.connectionId }, now)
    // 先に、エンジンに知らせる（端末の最初の枠より前に、エンジンが sid を知っているように）
    if (!(await sender.send(engine.connectionId, { a: 'open', sid, device: deviceId }))) {
      await dropSession(engineId, sid, connectionId, false)
      await engineGone(engineId, engine.connectionId)
      return refused('offline')
    }
    await sender.send(connectionId, { a: 'joined' })
    logger.info('device_joined', { connectionId, engineId, deviceId })
  }

  async function fromEngine(connection: ConnectionRecord, message: Record<string, unknown>): Promise<void> {
    const { connectionId, engineId } = connection
    switch (message.a) {
      case 'allow': {
        if (!isIdList(message.devices, MAX_ALLOWED_DEVICES) || typeof message.pairing !== 'boolean') break
        return stores.engines.allow(engineId, message.devices, message.pairing)
      }
      case 'frame': {
        if (!isSid(message.sid) || !isFrame(message.d)) break
        const session = await stores.sessions.get(engineId, message.sid)
        // 枠は、そのまま渡す。相手が、もういなければ、エンジンに `close` を返す
        if (session && (await sender.send(session.connectionId, { a: 'frame', d: message.d }))) return
        if (session) await dropSession(engineId, session.sid, session.connectionId, false)
        await sender.send(connectionId, { a: 'close', sid: message.sid })
        return
      }
      case 'close': {
        if (!isSid(message.sid)) break
        const session = await stores.sessions.get(engineId, message.sid)
        if (session) await dropSession(engineId, session.sid, session.connectionId, true)
        return
      }
      case 'notify':
        return notify(connection, message)
    }
    logger.info('bad_request', { connectionId, engineId })
    await error(connectionId, 'bad_request')
  }

  /** スマホへの通知。文面は、種類から決まった文を作る（エンジンは、文面を渡せない） */
  async function notify(connection: ConnectionRecord, message: Record<string, unknown>): Promise<void> {
    const { connectionId, engineId } = connection
    const now = clock()
    if ((await countUp(stores.counters, rateKey('notify', engineId), now)) > NOTIFY_LIMIT) return void (await error(connectionId, 'rate_limited'))
    const { devices, kind } = message
    if (!isIdList(devices, MAX_NOTIFY_DEVICES) || !isNotifyKind(kind)) return void (await error(connectionId, 'bad_request'))
    const engine = await stores.engines.get(engineId)
    // 送るのは、そのエンジンの「つないでよい端末」にあるものだけ
    const allowed = [...new Set(devices)].filter((deviceId) => engine?.devices.includes(deviceId))
    const text = { title: config.appName, body: NOTIFY_TEXT[kind], kind }
    const results = await Promise.all(
      allowed.map(async (deviceId) => {
        const target = await stores.pushTargets.get(engineId, deviceId)
        if (!target) return 'none'
        const result = await deps.push.send(target, text)
        // 無効と分かった宛先は、消す。送れた宛先は、期限を延ばす
        if (result === 'invalid') await stores.pushTargets.remove(engineId, deviceId)
        if (result === 'sent') await stores.pushTargets.put(engineId, deviceId, target, now)
        return result
      }),
    )
    const count = (what: string) => results.filter((result) => result === what).length
    logger.info('notify', { engineId, kind, asked: devices.length, sent: count('sent'), skipped: count('skipped'), invalid: count('invalid'), failed: count('failed') })
  }

  async function fromDevice(connection: ConnectionRecord, message: Record<string, unknown>): Promise<void> {
    const { connectionId, engineId } = connection
    const [deviceId, sid, peer] = [connection.deviceId!, connection.sid!, connection.peer!]
    switch (message.a) {
      case 'frame': {
        if (!isFrame(message.d)) break
        if (await sender.send(peer, { a: 'frame', sid, d: message.d })) return
        // エンジンが、もういない
        await dropSession(engineId, sid, connectionId, true)
        await engineGone(engineId, peer)
        return
      }
      case 'push_register': {
        const target = pushTarget(message)
        if (!target) break
        await stores.pushTargets.put(engineId, deviceId, target, clock())
        logger.info('push_registered', { engineId, deviceId, provider: target.provider })
        return
      }
      case 'push_unregister': {
        await stores.pushTargets.remove(engineId, deviceId)
        logger.info('push_unregistered', { engineId, deviceId })
        return
      }
    }
    logger.info('bad_request', { connectionId, engineId, deviceId })
    await error(connectionId, 'bad_request')
  }

  return {
    /** つながった。名乗る（engine_hello・join）までは、何も控えない */
    async connect(_connectionId: string): Promise<void> {},

    /** 1通、届いた。`ip` は、相手の IP アドレス（回数の制限に使う。記録には出さない） */
    async message(connectionId: string, ip: string, raw: string): Promise<void> {
      const message = raw.length <= MAX_MESSAGE ? parseObject(raw) : null
      if (message?.a === 'ping') return void (await sender.send(connectionId, { a: 'pong' }))
      const connection = await stores.connections.get(connectionId)
      if (connection) {
        if (!message) return void (await error(connectionId, 'bad_request'))
        return connection.role === 'engine' ? fromEngine(connection, message) : fromDevice(connection, message)
      }
      if (message?.a === 'engine_hello') return engineHello(connectionId, ip, message)
      if (message?.a === 'join') return join(connectionId, ip, message)
      logger.info('bad_request', { connectionId })
      await refuse(connectionId, 'bad_request')
    },

    /** 切れた。エンジンなら、その端末たちに `closed` を。端末なら、エンジンに `close` を送る */
    async disconnect(connectionId: string): Promise<void> {
      const connection = await stores.connections.get(connectionId)
      if (!connection) return
      await stores.connections.remove(connectionId)
      const { engineId } = connection
      if (connection.role === 'engine') {
        if (await stores.engines.detach(engineId, connectionId)) await dropAllSessions(engineId)
        logger.info('engine_left', { connectionId, engineId })
        return
      }
      await stores.sessions.remove(engineId, connection.sid!)
      await sender.send(connection.peer!, { a: 'close', sid: connection.sid })
      logger.info('device_left', { connectionId, engineId, deviceId: connection.deviceId })
    },
  }
}
