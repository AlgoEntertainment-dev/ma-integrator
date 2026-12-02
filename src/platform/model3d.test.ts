import { describe, expect, it } from 'vitest'
import { isFbx } from './model3d'

describe('0.5.3：3D のファイルを、中身の先頭で見分ける', () => {
  it('バイナリの FBX（Tripo P2 の四角い面）と glb を取り違えない', () => {
    const bytes = (s: string) => new TextEncoder().encode(s)
    expect(isFbx(bytes('Kaydara FBX Binary  \0\x1a\0rest'))).toBe(true)
    expect(isFbx(bytes('glTF\x02\0\0\0rest'))).toBe(false)
    expect(isFbx(bytes('Kaydara'))).toBe(false)
  })
})
