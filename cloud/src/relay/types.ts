// 中継の記録と、その置き場所の取り決め（docs/design/cloud-api.md の 1.8）。
// 置き場所は、メモリ（memory.ts。テストと手元のサーバー）か、DynamoDB（dynamo.ts。本番）。
import type { PublicKeys } from '../license/token.ts'
import type { PushTarget } from '../push/types.ts'
import type { CounterStore } from '../shared/util.ts'

export interface EngineRecord {
  engineId: string
  /** secret の SHA-256（secret そのものは、持たない） */
  secretHash: string
  /** ライセンスの内部の ID（札が付いていて、正しかったとき） */
  licenseId: string | null
  /** いまの接続。つないでいなければ null */
  connectionId: string | null
  /** つないでよい端末の ID */
  devices: string[]
  /** 組み合わせの受け付け中か */
  pairing: boolean
}

export interface ConnectionRecord {
  connectionId: string
  role: 'engine' | 'device'
  engineId: string
  /** 端末のときだけ */
  deviceId: string | null
  sid: string | null
  /** 端末のとき：つないだ先の、エンジンの接続 */
  peer: string | null
}

/** 端末の接続（エンジンごとに、16 まで） */
export interface DeviceSession {
  sid: string
  connectionId: string
  deviceId: string
}

export interface EngineHello {
  connectionId: string
  devices: string[]
  pairing: boolean
  licenseId: string | null
}

export interface RelayStores {
  engines: {
    get(engineId: string): Promise<EngineRecord | null>
    /** 初めて見る engineId なら、secret の SHA-256 を控えて作る。もうあれば、そのまま返す（上書きしない） */
    claim(engineId: string, secretHash: string, now: number): Promise<EngineRecord>
    /** いまの接続と、つないでよい端末を、新しくする。前の接続の ID を返す（無ければ null） */
    attach(engineId: string, hello: EngineHello, now: number): Promise<string | null>
    allow(engineId: string, devices: string[], pairing: boolean): Promise<void>
    /** いまの接続が `connectionId` のときだけ、外す。外したら true */
    detach(engineId: string, connectionId: string): Promise<boolean>
  }
  connections: {
    get(connectionId: string): Promise<ConnectionRecord | null>
    put(record: ConnectionRecord, now: number): Promise<void>
    remove(connectionId: string): Promise<void>
  }
  sessions: {
    /** 端末の接続を足す。そのエンジンの接続が、もう `max` あれば、足さずに false */
    add(engineId: string, session: DeviceSession, max: number, now: number): Promise<boolean>
    get(engineId: string, sid: string): Promise<DeviceSession | null>
    list(engineId: string): Promise<DeviceSession[]>
    remove(engineId: string, sid: string): Promise<void>
  }
  pushTargets: {
    get(engineId: string, deviceId: string): Promise<PushTarget | null>
    /** 登録する。使ったとき（通知を送れたとき）も、これで期限を延ばす */
    put(engineId: string, deviceId: string, target: PushTarget, now: number): Promise<void>
    remove(engineId: string, deviceId: string): Promise<void>
  }
  counters: CounterStore
}

/** 相手に送るもの。API Gateway（本番）か、手元のサーバーの WebSocket */
export interface Sender {
  /** 送る。相手が、もういなければ false */
  send(connectionId: string, message: Record<string, unknown>): Promise<boolean>
  /** その接続を切る */
  close(connectionId: string): Promise<void>
}

export interface RelayConfig {
  /** 通知の題名（app.config.json の displayName） */
  appName: string
  /** ライセンスの札が無いエンジンを、断るか */
  requireLicense: boolean
  /** 札を確かめるための公開鍵（kid → 公開鍵） */
  licenseKeys: PublicKeys
}

/** 置いておく長さ（秒）。DynamoDB の、自動で消える仕組み（TTL）に使う */
export const ENGINE_LIFE = 90 * 86400
export const CONNECTION_LIFE = 150 * 60
export const PUSH_TARGET_LIFE = 180 * 86400
