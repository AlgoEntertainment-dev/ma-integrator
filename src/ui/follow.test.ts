import { describe, expect, it } from 'vitest'
import { canScroll, gapToBottom, isNearBottom, wheelPixels } from './follow'

describe('会話の欄を一番下に合わせる計算', () => {
  it('下の端までの残りと、一番下の近くかどうか', () => {
    expect(gapToBottom({ scrollTop: 900, scrollHeight: 1500, clientHeight: 500 })).toBe(100)
    expect(isNearBottom({ scrollTop: 900, scrollHeight: 1500, clientHeight: 500 })).toBe(false)
    expect(isNearBottom({ scrollTop: 950, scrollHeight: 1500, clientHeight: 500 })).toBe(true)
    // 端数で、はみ出しても、負にはしない
    expect(gapToBottom({ scrollTop: 1000.5, scrollHeight: 1500, clientHeight: 500 })).toBe(0)
  })

  it('中の枠が端まで来たら、もう動けないとみなす（続きは会話の欄を動かす）', () => {
    const box = { scrollTop: 0, scrollHeight: 1000, clientHeight: 240 }
    expect(canScroll(box, 100)).toBe(true)
    expect(canScroll(box, -100)).toBe(false)
    const end = { scrollTop: 760, scrollHeight: 1000, clientHeight: 240 }
    expect(canScroll(end, 100)).toBe(false)
    expect(canScroll(end, -100)).toBe(true)
    // 中身が枠に収まっているなら、どちらにも動けない
    expect(canScroll({ scrollTop: 0, scrollHeight: 241, clientHeight: 240 }, 100)).toBe(false)
  })

  it('ホイールの量を px に直す', () => {
    expect(wheelPixels(120, 0, 500)).toBe(120)
    expect(wheelPixels(3, 1, 500)).toBe(120)
    expect(wheelPixels(1, 2, 500)).toBe(500)
  })
})
