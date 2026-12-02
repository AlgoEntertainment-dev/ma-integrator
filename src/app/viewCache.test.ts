import { describe, expect, it } from 'vitest'
import { keepRecent } from './viewCache'

describe('keepRecent（0.6.7：頼んで届いた中身の控え）', () => {
  it('数の上限を超えたら、古いほうから外す。同じ名前は、いちばん新しい扱いにする', () => {
    let v: Record<string, string> = {}
    for (const k of ['a', 'b', 'c']) v = keepRecent(v, k, k, 3, 100)
    v = keepRecent(v, 'a', 'a2', 3, 100)
    v = keepRecent(v, 'd', 'd', 3, 100)
    expect(Object.keys(v)).toEqual(['c', 'a', 'd'])
    expect(v.a).toBe('a2')
  })
  it('文字の合計の上限を超えたら、古いほうから外す。届いたばかりのものは、大きくても持つ', () => {
    let v = keepRecent({}, 'a', 'x'.repeat(60), 10, 100)
    v = keepRecent(v, 'b', 'x'.repeat(60), 10, 100)
    expect(Object.keys(v)).toEqual(['b'])
    v = keepRecent(v, 'c', 'x'.repeat(500), 10, 100)
    expect(Object.keys(v)).toEqual(['c'])
  })
})
