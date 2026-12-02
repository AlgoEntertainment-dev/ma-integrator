import { describe, expect, it } from 'vitest'
import { buildMessages, mergeConsecutive } from './history'
import { seat, seatEntry, userEntry } from './testUtil'

const a = seat('a', 'アルファ', 'あなたは慎重なレビュアーです。')
const b = seat('b', 'ベータ')
const c = seat('c', 'ガンマ')

describe('buildMessages：席ごとの履歴の組み立て', () => {
  it('自分の発言は assistant、ユーザーの発言はラベル付きの user になる', () => {
    const t = [userEntry('こんにちは'), seatEntry(a, 'どうも'), userEntry('調子は？')]
    const m = buildMessages({ seat: a, transcript: t, view: 'all' })
    expect(m.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(m[1].content).toBe('[ユーザー]\nこんにちは')
    expect(m[2].content).toBe('どうも')
    expect(m[3].content).toBe('[ユーザー]\n調子は？')
  })

  it('ほかの席の発言は、表示名のラベル付きの user になる', () => {
    const t = [userEntry('議題'), seatEntry(a, 'Aの意見'), seatEntry(b, 'Bの意見')]
    const m = buildMessages({ seat: a, transcript: t, view: 'all' })
    expect(m[m.length - 1]).toEqual({ role: 'user', content: '[ベータ]\nBの意見' })
  })

  it('user が連続したら1つにまとめる', () => {
    const t = [userEntry('議題'), seatEntry(b, 'Bの意見'), seatEntry(c, 'Cの意見')]
    const m = buildMessages({ seat: a, transcript: t, view: 'all' })
    expect(m).toHaveLength(2)
    expect(m[1].role).toBe('user')
    expect(m[1].content).toBe('[ユーザー]\n議題\n\n[ベータ]\nBの意見\n\n[ガンマ]\nCの意見')
  })

  it('どの席から見ても、system のあとは user と assistant が交互に並び、user で終わる', () => {
    const t = [
      userEntry('1'),
      seatEntry(a, 'a1'),
      seatEntry(b, 'b1'),
      seatEntry(c, 'c1'),
      seatEntry(a, 'a2'),
      seatEntry(a, 'a3'),
      userEntry('2'),
      seatEntry(c, 'c2'),
    ]
    for (const s of [a, b, c]) {
      const m = buildMessages({ seat: s, transcript: t, view: 'all' })
      expect(m[0].role).toBe('system')
      const body = m.slice(1)
      expect(body[0].role).toBe('user')
      expect(body[body.length - 1].role).toBe('user')
      for (let i = 1; i < body.length; i++) expect(body[i].role).not.toBe(body[i - 1].role)
    }
  })

  it('席の役割の指示とモードの指示は system に入る', () => {
    const m = buildMessages({ seat: a, transcript: [userEntry('x')], view: 'all', instruction: 'モードの指示です' })
    expect(m[0].role).toBe('system')
    expect(m[0].content).toContain('あなたは慎重なレビュアーです。')
    expect(m[0].content).toContain('モードの指示です')
    expect(m[0].content).toContain('アルファ')
    expect(m.filter((x) => x.role === 'system')).toHaveLength(1)
  })

  it('途中で足した席にも、それまでの記録を同じルールで渡す', () => {
    const t = [userEntry('議題'), seatEntry(a, 'Aの意見'), seatEntry(b, 'Bの意見'), userEntry('続けて')]
    const m = buildMessages({ seat: c, transcript: t, view: 'all' })
    expect(m.map((x) => x.role)).toEqual(['system', 'user'])
    expect(m[1].content).toBe('[ユーザー]\n議題\n\n[アルファ]\nAの意見\n\n[ベータ]\nBの意見\n\n[ユーザー]\n続けて')
  })

  it('view が own なら、ほかの席の発言を含めない（並列の独立回答）', () => {
    const t = [userEntry('質問1'), seatEntry(a, 'Aの答え'), seatEntry(b, 'Bの答え'), userEntry('質問2')]
    const m = buildMessages({ seat: a, transcript: t, view: 'own' })
    expect(m.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(JSON.stringify(m)).not.toContain('Bの答え')
  })

  it('失敗・中断・生成中の発言は履歴に入れない', () => {
    const t = [
      userEntry('質問'),
      seatEntry(b, '失敗', { status: 'error' }),
      seatEntry(b, '途中まで', { status: 'aborted' }),
      seatEntry(b, '生成中', { status: 'streaming' }),
    ]
    const m = buildMessages({ seat: a, transcript: t, view: 'all' })
    expect(m).toHaveLength(2)
    expect(m[1].content).toBe('[ユーザー]\n質問')
  })

  it('最後が自分の発言なら、進行役の一言を足して user で終わらせる', () => {
    const t = [userEntry('質問'), seatEntry(b, 'Bの答え'), seatEntry(a, 'Aの答え')]
    const m = buildMessages({ seat: a, transcript: t, view: 'all' })
    expect(m[m.length - 1].role).toBe('user')
    expect(m[m.length - 1].content).toContain('[進行]')
  })

  it('cue は進行役の発言として末尾に入り、直前の user とまとまる', () => {
    const t = [userEntry('質問'), seatEntry(b, 'Bの答え')]
    const m = buildMessages({ seat: a, transcript: t, view: 'all', cue: 'まとめてください' })
    expect(m).toHaveLength(2)
    expect(m[1].content.endsWith('[進行]\nまとめてください')).toBe(true)
  })

  it('記録に残った表示名を使う（あとで席を改名しても過去のラベルは変わらない）', () => {
    const t = [userEntry('質問'), seatEntry(b, 'Bの答え')]
    const renamed = { ...b, name: '新しい名前' }
    const m = buildMessages({ seat: a, transcript: t, view: 'all' })
    expect(m[1].content).toContain('[ベータ]')
    expect(renamed.name).not.toBe('ベータ')
  })
})

describe('mergeConsecutive', () => {
  it('同じ role の連続をまとめ、元の配列は変えない', () => {
    const src = [
      { role: 'user' as const, content: '1' },
      { role: 'user' as const, content: '2' },
      { role: 'assistant' as const, content: '3' },
      { role: 'assistant' as const, content: '4' },
    ]
    expect(mergeConsecutive(src)).toEqual([
      { role: 'user', content: '1\n\n2' },
      { role: 'assistant', content: '3\n\n4' },
    ])
    expect(src[0].content).toBe('1')
  })
})
