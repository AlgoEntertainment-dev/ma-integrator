import { describe, expect, it } from 'vitest'
import { left, newDraft, received, typed, type Draft } from './draft'

// 席の表示名などの入力欄：打った文字は、エンジンに送って、戻ってきた値が届く。戻ってくるまでに、少し時間がかかる。
// そのあいだに打った文字や、日本語の変換の途中の文字が、おかしくならないこと。

/** 打って、送った値を集める */
function type(draft: Draft, value: string, composing = false): { draft: Draft; sent: string[] } {
  const result = typed(draft, value, composing)
  return { draft: result.draft, sent: result.commit === undefined ? [] : [result.commit] }
}

describe('入力欄の下書き', () => {
  it('日本語の変換の途中の文字は、送らない。確定したときに、まとめて送る', () => {
    let draft = newDraft('')
    const sent: string[] = []
    // 「かいはつ」と打って、変換して、「開発」で確定する
    for (const text of ['ｋ', 'か', 'かい', 'かいは', 'かいはつ', '開発']) {
      const step = type(draft, text, true)
      draft = step.draft
      sent.push(...step.sent)
      expect(draft.local).toBe(text)
    }
    expect(sent).toEqual([])
    const done = type(draft, '開発')
    expect(done.sent).toEqual(['開発'])
    expect(done.draft.local).toBe('開発')
    // 確定のあとに、同じ値の知らせが、もう一度届くブラウザがある。2回は、送らない
    expect(type(done.draft, '開発').sent).toEqual([])
  })

  it('変換の途中に、エンジンから前の値が届いても、打っている文字は、そのまま', () => {
    let draft = type(newDraft('席1'), '席1の', false).draft
    // 変換を始めた
    draft = type(draft, '席1のｔ', true).draft
    draft = type(draft, '席1のた', true).draft
    // ここで、さっき送った「席1の」が、エンジンから戻ってくる
    draft = received(draft, '席1の', true)
    expect(draft.local).toBe('席1のた')
    expect(draft.pending).toEqual([])
    // 確定する
    const done = type(draft, '席1の担当')
    expect(done.sent).toEqual(['席1の担当'])
    expect(received(done.draft, '席1の担当', false).local).toBe('席1の担当')
  })

  it('速く打って、少し前の値が、遅れて戻ってきても、打った文字は消えない', () => {
    let draft = newDraft('')
    const sent: string[] = []
    for (const text of ['a', 'ab', 'abc', 'abcd']) {
      const step = type(draft, text)
      draft = step.draft
      sent.push(...step.sent)
    }
    expect(sent).toEqual(['a', 'ab', 'abc', 'abcd'])
    // 戻ってくるのは、送った順に、遅れて
    for (const echo of ['a', 'ab']) {
      draft = received(draft, echo, false)
      expect(draft.local).toBe('abcd')
    }
    expect(draft.pending).toEqual(['abc', 'abcd'])
    // 途中のぶんが、まとめて飛ばされて、最後の値だけが届いても、よい
    draft = received(draft, 'abcd', false)
    expect(draft).toEqual({ local: 'abcd', pending: [] })
  })

  it('自分が送っていない値（ほかの画面での変更、テンプレートの当てはめ）は、取り込む', () => {
    let draft = type(newDraft('席1'), '席1a').draft
    draft = received(draft, '席1a', false)
    // テンプレートを当てはめて、名前が変わった
    draft = received(draft, '調査係', false)
    expect(draft).toEqual({ local: '調査係', pending: [] })
    // 変換の途中は、取り込むのを待つ（打っているほうを、壊さない）
    const composing = type(draft, '調査係ｎ', true).draft
    expect(received(composing, 'まとめ役', true).local).toBe('調査係ｎ')
  })

  it('同じ文字に戻したとき（打って、消して、また打つ）も、戻ってきた値を、取り違えない', () => {
    let draft = newDraft('')
    for (const text of ['a', '', 'a']) draft = type(draft, text).draft
    expect(draft.pending).toEqual(['a', '', 'a'])
    draft = received(draft, 'a', false)
    expect(draft).toEqual({ local: 'a', pending: ['', 'a'] })
    draft = received(draft, '', false)
    draft = received(draft, 'a', false)
    expect(draft).toEqual({ local: 'a', pending: [] })
  })

  it('入力欄を離れたら、エンジンの値にそろえる', () => {
    expect(left('席1')).toEqual({ local: '席1', pending: [] })
    // 何も打っていないときに、同じ値が届いても、何も変わらない（描き直さない）
    const draft = newDraft('席1')
    expect(received(draft, '席1', false)).toBe(draft)
  })
})
