// 署名つきの札（docs/design/cloud-api.md の 2.3）。
// 形：<中身>.<署名>。どちらも base64url（= なし）。署名は Ed25519 で、署名するのは <中身> の文字列（ASCII のバイト列）。
// 本番の署名の鍵は AWS KMS の中にあり、取り出せない。ここでは「署名するもの」（Signer）として受け取るだけ。
import { createPublicKey, generateKeyPairSync, sign as nodeSign, verify as nodeVerify, type KeyObject } from 'node:crypto'
import { DAY, fromBase64Url, sha256Hex, toBase64Url } from '../shared/util.ts'

export type Plan = 'dev' | 'team'

export interface TokenPayload {
  /** 版。いまは 1 */
  v: 1
  /** 署名に使った鍵の名前 */
  kid: string
  /** ライセンスの、公開してよい番号（licenseKey ではない） */
  lic: string
  plan: Plan
  seats: number
  /** 端末の識別子 */
  sub: string
  trial: boolean
  iat: number
  exp: number
  paidUntil: number
}

/** 署名するもの。本番は KMS、手元とテストは、その場で作った鍵 */
export interface Signer {
  kid: string
  sign(bytes: Uint8Array): Promise<Uint8Array>
}

/** 確かめるための公開鍵。鍵の名前（kid）→ 公開鍵（32バイトを base64 にしたもの） */
export type PublicKeys = Record<string, string>

/** 札の期限は、長くても 14日（つなげないあいだの猶予） */
export const TOKEN_LIFE = 14 * DAY
/** 契約の期限を過ぎてからの猶予 */
export const GRACE = 3 * DAY

/** 札の期限：min(いま＋14日, 契約の期限＋3日) */
export const tokenExpiry = (now: number, paidUntil: number): number => Math.min(now + TOKEN_LIFE, paidUntil + GRACE)

export type TokenFields = Pick<TokenPayload, 'lic' | 'plan' | 'seats' | 'sub' | 'trial' | 'paidUntil'>

export async function buildToken(signer: Signer, fields: TokenFields, now: number): Promise<string> {
  const payload: TokenPayload = {
    v: 1,
    kid: signer.kid,
    lic: fields.lic,
    plan: fields.plan,
    seats: fields.seats,
    sub: fields.sub,
    trial: fields.trial,
    iat: now,
    exp: tokenExpiry(now, fields.paidUntil),
    paidUntil: fields.paidUntil,
  }
  const body = toBase64Url(JSON.stringify(payload))
  const signature = await signer.sign(Buffer.from(body, 'ascii'))
  return body + '.' + toBase64Url(signature)
}

// Ed25519 の公開鍵を、決まった入れ物（SPKI の DER）に入れるときの、頭の12バイト
const SPKI_HEAD = Buffer.from('302a300506032b6570032100', 'hex')

/** KMS などが返す公開鍵（SPKI の DER）から、32バイトの公開鍵を取り出す */
export function rawPublicKey(spki: Uint8Array): Uint8Array {
  const der = Buffer.from(spki)
  if (der.length !== 44 || !der.subarray(0, 12).equals(SPKI_HEAD)) throw new Error('Ed25519 の公開鍵ではありません')
  return new Uint8Array(der.subarray(12))
}

/** 鍵の名前（kid）は、公開鍵から決まる（SHA-256 の先頭8バイトを16進にしたもの）。鍵を替えると、名前も変わる */
export const kidOf = (publicKey: Uint8Array): string => sha256Hex(publicKey).slice(0, 16)

function keyObject(publicKeyBase64: string): KeyObject | null {
  const raw = Buffer.from(publicKeyBase64, 'base64')
  if (raw.length !== 32) return null
  return createPublicKey({ key: Buffer.concat([SPKI_HEAD, raw]), format: 'der', type: 'spki' })
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/**
 * 札を確かめる。署名が正しく、中身の形が正しければ、中身を返す。そうでなければ null。
 * `now` を渡したときは、期限（exp）も確かめる。`sub` が自分の識別子と同じかどうかは、呼ぶ側が確かめる。
 */
export function verifyToken(token: unknown, keys: PublicKeys, now?: number): TokenPayload | null {
  if (typeof token !== 'string' || token.length > 2000) return null
  const parts = token.split('.')
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null
  let payload: Partial<TokenPayload>
  try {
    payload = JSON.parse(Buffer.from(fromBase64Url(parts[0])).toString('utf8'))
  } catch {
    return null
  }
  if (payload === null || typeof payload !== 'object' || payload.v !== 1 || typeof payload.kid !== 'string') return null
  if (!Object.hasOwn(keys, payload.kid)) return null
  const key = keyObject(keys[payload.kid])
  const signature = fromBase64Url(parts[1])
  if (!key || signature.length !== 64 || !nodeVerify(null, Buffer.from(parts[0], 'ascii'), key, signature)) return null
  const shapeOk =
    typeof payload.lic === 'string' &&
    (payload.plan === 'dev' || payload.plan === 'team') &&
    isCount(payload.seats) &&
    typeof payload.sub === 'string' &&
    typeof payload.trial === 'boolean' &&
    isCount(payload.iat) &&
    isCount(payload.exp) &&
    isCount(payload.paidUntil)
  if (!shapeOk) return null
  if (now !== undefined && now >= payload.exp!) return null
  return payload as TokenPayload
}

export interface SignerInfo {
  signer: Signer
  /** 公開鍵（32バイトを base64 にしたもの）。アプリに埋め込むのは、これ */
  publicKey: string
  kid: string
}

/** その場で作った Ed25519 の鍵で署名する（手元のサーバーと、テスト用。本番では使わない） */
export function createLocalSigner(privateKey: KeyObject = generateKeyPairSync('ed25519').privateKey): SignerInfo {
  const raw = rawPublicKey(createPublicKey(privateKey).export({ format: 'der', type: 'spki' }))
  const kid = kidOf(raw)
  return {
    signer: { kid, sign: async (bytes) => new Uint8Array(nodeSign(null, bytes, privateKey)) },
    publicKey: Buffer.from(raw).toString('base64'),
    kid,
  }
}

/** KMS のうち、ここで使う2つだけ（AWS の SDK は、handlers の側で、この形に合わせて渡す） */
export interface KmsLike {
  /** ED25519_SHA_512 で、渡したバイト列そのもの（RAW）に署名する */
  sign(message: Uint8Array): Promise<Uint8Array>
  /** 公開鍵（SPKI の DER） */
  getPublicKey(): Promise<Uint8Array>
}

/** KMS の中の鍵で署名する。秘密の鍵は、KMS の外に出ない */
export async function createKmsSigner(kms: KmsLike): Promise<SignerInfo> {
  const raw = rawPublicKey(await kms.getPublicKey())
  const kid = kidOf(raw)
  return {
    signer: {
      kid,
      async sign(bytes) {
        const signature = await kms.sign(bytes)
        if (signature.length !== 64) throw new Error('KMS の署名の長さが、Ed25519 のものではありません')
        return signature
      },
    },
    publicKey: Buffer.from(raw).toString('base64'),
    kid,
  }
}
