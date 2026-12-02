// 知らせの署名（Paddle の形）。ヘッダーは「ts=<秒>;h1=<16進>」。
// 「ts + ":" + 本文そのまま」を HMAC-SHA256 したものが、h1。時刻のずれは 5 分まで。
// 疑似の支払い（fake）も、同じ形を使う（ヘッダーの名前だけが違う）。
import { createHmac } from 'node:crypto'
import { sameText } from '../shared/util.ts'

export const SIGNATURE_TOLERANCE = 300

export const signBody = (secret: string, ts: number | string, rawBody: string): string => createHmac('sha256', secret).update(ts + ':' + rawBody).digest('hex')

export const signatureHeader = (secret: string, ts: number, rawBody: string): string => 'ts=' + ts + ';h1=' + signBody(secret, ts, rawBody)

export function verifySignature(secret: string, header: string | undefined, rawBody: string, now: number): boolean {
  if (!secret || typeof header !== 'string' || header.length > 1000) return false
  let ts = ''
  const hashes: string[] = []
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    const [name, value] = [part.slice(0, at).trim(), part.slice(at + 1).trim()]
    if (name === 'ts') ts = value
    // 秘密を替えている途中は、h1 が2つ付くことがある。どれかが合えばよい
    if (name === 'h1') hashes.push(value)
  }
  if (!/^\d{1,12}$/.test(ts) || Math.abs(now - Number(ts)) > SIGNATURE_TOLERANCE) return false
  const expected = signBody(secret, ts, rawBody)
  let ok = false
  for (const hash of hashes) if (sameText(hash.toLowerCase(), expected)) ok = true
  return ok
}
