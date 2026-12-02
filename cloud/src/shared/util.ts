// 中継とライセンスの両方で使う、小さな道具。Node の標準機能だけを使う。
import { createHash, timingSafeEqual } from 'node:crypto'

/** いまの時刻（秒）を返すもの。テストでは、好きな時刻を返すものに差し替える */
export type Clock = () => number

export const systemClock: Clock = () => Math.floor(Date.now() / 1000)

export const DAY = 86400

/** 記録（ログ）に出してよい項目。ID・エラーの種類・数だけ。枠の中身、秘密、番号、宛先は、入れない */
export type LogFields = Record<string, string | number | boolean | null | undefined>

export interface Logger {
  info(event: string, fields?: LogFields): void
  warn(event: string, fields?: LogFields): void
}

/** 1行＝1つの JSON で、標準出力に出す（Lambda では、CloudWatch Logs に入る） */
export const consoleLogger: Logger = {
  info: (event, fields) => console.log(JSON.stringify({ level: 'info', event, ...fields })),
  warn: (event, fields) => console.warn(JSON.stringify({ level: 'warn', event, ...fields })),
}

export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex')

export const toBase64Url = (data: string | Uint8Array): string => Buffer.from(data).toString('base64url')

export const fromBase64Url = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64url'))

/** 2つの文字列が同じかを、時間の差が出ない比べ方で確かめる（1文字ずつ当てていく攻撃を防ぐ） */
export function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** JSON の文字列を、物（オブジェクト）として読む。物でなければ null */
export function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** 回数の数えの置き場所。「窓」は、1分ごとの区切りの番号 */
export interface CounterStore {
  /** その窓の数を1つ増やして、増やしたあとの数を返す。`expires`（秒）を過ぎたら、消えてよい */
  add(key: string, window: number, expires: number): Promise<number>
  /** その窓の、いまの数 */
  get(key: string, window: number): Promise<number>
}

const WINDOW = 60

/** 数える相手の名前を作る。IP アドレスなどは、そのまま置かずに、SHA-256 にして短くする */
export const rateKey = (what: string, who: string): string => what + ':' + sha256Hex(who).slice(0, 32)

/** 1つ数えて、この1分間の回数を返す */
export const countUp = (counters: CounterStore, key: string, now: number): Promise<number> => counters.add(key, Math.floor(now / WINDOW), now + 5 * WINDOW)

/** 数えずに、この1分間の回数を見る */
export const countNow = (counters: CounterStore, key: string, now: number): Promise<number> => counters.get(key, Math.floor(now / WINDOW))

/** メモリの中だけの、回数の数え（テストと、手元のサーバー用） */
export class MemoryCounters implements CounterStore {
  private counts = new Map<string, number>()

  async add(key: string, window: number): Promise<number> {
    // 古い窓の数えは、ためこまない
    if (this.counts.size > 10_000) for (const name of this.counts.keys()) if (!name.endsWith('#' + window)) this.counts.delete(name)
    const name = key + '#' + window
    const count = (this.counts.get(name) ?? 0) + 1
    this.counts.set(name, count)
    return count
  }

  async get(key: string, window: number): Promise<number> {
    return this.counts.get(key + '#' + window) ?? 0
  }
}

/** 記録に出してよい、短い種類の名前を持つエラー（外のサービスの返事の中身などは、持たせない） */
export class CodedError extends Error {
  code: string

  constructor(code: string) {
    super(code)
    this.code = code
  }
}

/** エラーから、記録に出してよい名前だけを取り出す（エラーの文は、出さない） */
export const errorCode = (error: unknown): string => (error instanceof CodedError ? error.code : error instanceof Error ? error.name : 'unknown')
