// ライセンスの番号（docs/design/cloud-api.md の 2.1）。
// 形：MAIC-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX。X は、読み間違えにくい30種類の英数字。25文字で、約122ビット。
// サーバーは、番号そのものは保存しない（SHA-256 だけを持つ）。記録（ログ）にも出さない。
import { randomBytes } from 'node:crypto'
import { sha256Hex } from '../shared/util.ts'

export const KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'
export const KEY_PATTERN = /^MAIC(-[ABCDEFGHJKMNPQRSTVWXYZ23456789]{5}){5}$/

/** 乱数のバイト列を作るもの（テストで差し替えられるように） */
export type RandomBytes = (size: number) => Uint8Array

/** 新しい番号を作る。どの文字も、同じ確からしさで出るようにする（かたよりのある値は、捨てて取り直す） */
export function newLicenseKey(random: RandomBytes = randomBytes): string {
  const letters: string[] = []
  while (letters.length < 25) {
    for (const byte of random(32)) {
      // 240 は 30 の倍数。240 以上を使うと、前のほうの文字が少しだけ出やすくなるので、捨てる
      if (byte < 240 && letters.length < 25) letters.push(KEY_ALPHABET[byte % 30])
    }
  }
  const groups = [0, 5, 10, 15, 20].map((start) => letters.slice(start, start + 5).join(''))
  return 'MAIC-' + groups.join('-')
}

/** 入力された番号を、決まった形にそろえる（前後の空白を取り、大文字にする）。形が違えば null */
export function normalizeLicenseKey(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 64) return null
  const key = input.trim().toUpperCase()
  return KEY_PATTERN.test(key) ? key : null
}

/** 保存するのは、これだけ（番号から、SHA-256 を作る） */
export const licenseKeyHash = (key: string): string => sha256Hex(key)

/** ライセンスの、公開してよい番号（内部の ID）。札の `lic` に入る */
export const newLicenseId = (random: RandomBytes = randomBytes): string => 'lic_' + Buffer.from(random(10)).toString('hex')
