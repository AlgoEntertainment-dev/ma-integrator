import { describe, expect, it } from 'vitest'
import { contextWarnings, estimateContextTokens, estimateTokens } from './context'
import { createMockProvider } from './mock'
import { buildSteps, DEFAULT_MODE } from './presets'
import { runSteps } from './runner'
import { idGen, seat, seatEntry, userEntry } from './testUtil'

const a = seat('a', 'アルファ')
const b = seat('b', 'ベータ')

// 提供元が数えた使用量つきの、過去の応答
const answered = (s: typeof a, content: string, promptTokens: number, completionTokens: number, extra = {}) =>
  seatEntry(s, content, { usage: { promptTokens, completionTokens }, promptView: 'all', ...extra })

describe('コンテキスト上限の見込み（直前の応答の入力トークン数が基準）', () => {
  it('基準になる応答が無いときだけ、全体を文字数から見積もる', () => {
    const r = estimateContextTokens(a, [userEntry('あ'.repeat(100))], 'all')
    expect(r.basis).toBe('estimate')
    expect(r.tokens).toBeGreaterThan(100)
  })

  it('直前の応答の入力トークン数＋その出力トークン数を基準にする（文字数は見ない）', () => {
    // 文字数からは数十トークンにしか見えないが、提供元は入力 5,000・出力 300 と数えた
    const t = [userEntry('短い質問'), answered(a, '短い答え', 5000, 300)]
    expect(estimateContextTokens(a, t, 'all')).toEqual({ tokens: 5300, basis: 'usage' })
  })

  it('そのあとに足された発言だけを、見積もりで上乗せする', () => {
    const next = 'あ'.repeat(50)
    const t = [userEntry('質問1'), answered(a, '答え1', 5000, 300), userEntry(next)]
    const r = estimateContextTokens(a, t, 'all')
    expect(r).toEqual({ tokens: 5300 + estimateTokens(next) + 4, basis: 'usage' })
    // ほかの席の発言も「足された分」に入る
    const withB = [...t, seatEntry(b, 'い'.repeat(20))]
    expect(estimateContextTokens(a, withB, 'all').tokens).toBe(r.tokens + 20 + 4)
  })

  it('入力中の文章（まだ送っていない分）も上乗せする', () => {
    const t = [userEntry('質問1'), answered(a, '答え1', 5000, 300)]
    expect(estimateContextTokens(a, t, 'all', 'う'.repeat(30)).tokens).toBe(5300 + 30 + 4)
    expect(estimateContextTokens(a, t, 'all', '   ').tokens).toBe(5300)
  })

  it('いちばん新しい応答を基準にする', () => {
    const t = [userEntry('1'), answered(a, 'a1', 1000, 100), userEntry('2'), answered(a, 'a2', 3000, 200)]
    expect(estimateContextTokens(a, t, 'all').tokens).toBe(3200)
  })

  it('見せ方（view）が違う応答は基準にしない', () => {
    // 並列（自分の発言だけを見る）で答えた応答は、議論（全部を見る）の見込みの基準にならない
    const t = [userEntry('質問'), answered(a, '答え', 5000, 300, { promptView: 'own' })]
    expect(estimateContextTokens(a, t, 'all').basis).toBe('estimate')
    expect(estimateContextTokens(a, t, 'own')).toEqual({ tokens: 5300, basis: 'usage' })
  })

  it('並列（own）では、ほかの席の発言は上乗せしない', () => {
    const t = [userEntry('質問'), answered(a, 'Aの答え', 2000, 100, { promptView: 'own' }), seatEntry(b, 'い'.repeat(500))]
    expect(estimateContextTokens(a, t, 'own').tokens).toBe(2100)
  })

  it('同時に出した発言は、記録上は前にあっても、基準の入力には入っていないので上乗せする', () => {
    const same = { runId: 'r1', stepId: 'round-1', concurrent: true }
    const t = [
      userEntry('議題'),
      seatEntry(a, 'あ'.repeat(40), { ...same, usage: { promptTokens: 900, completionTokens: 40 }, promptView: 'all' }),
      answered(b, 'Bの答え', 1000, 50, same),
    ]
    // ベータの基準（入力 1,000）には、同時に答えたアルファの発言（40字）が入っていない
    expect(estimateContextTokens(b, t, 'all').tokens).toBe(1000 + 50 + 40 + 4)
  })

  it('履歴に残らない種類の応答（マネージャーの計画など）は、出力を上乗せしない', () => {
    const t = [userEntry('依頼'), answered(a, '{"tasks":[]}', 4000, 800, { kind: 'plan' })]
    expect(estimateContextTokens(a, t, 'all').tokens).toBe(4000)
  })

  it('失敗・中断した応答や、使用量の無い応答は基準にしない', () => {
    const t = [
      userEntry('質問'),
      answered(a, '答え1', 2000, 100),
      seatEntry(a, '途中', { status: 'aborted', usage: { promptTokens: 9999, completionTokens: 1 }, promptView: 'all' }),
      seatEntry(a, '使用量なし', { promptView: 'all' }),
    ]
    // 基準は 2,000+100。使用量の無い応答（5字）は「足された分」として見積もる
    expect(estimateContextTokens(a, t, 'all').tokens).toBe(2100 + 5 + 4)
  })
})

describe('コンテキスト上限の警告', () => {
  it('実数が上限の8割を超えたら警告する。文字数が少なくても見逃さない', () => {
    const t = [userEntry('短い質問'), answered(a, '短い答え', 8500, 100)]
    const w = contextWarnings([a, b], t, 'all', () => 10000)
    expect(w).toEqual([{ seatId: 'a', seatName: 'アルファ', estimatedTokens: 8600, contextLength: 10000, basis: 'usage' }])
  })

  it('文字数は多くても、実数が少なければ警告しない', () => {
    // 全角 9,000字は見積もりだと 9,000 トークンだが、提供元は 3,000 と数えた
    const t = [userEntry('あ'.repeat(9000)), answered(a, '答え', 3000, 10)]
    expect(contextWarnings([a], t, 'all', () => 10000)).toEqual([])
  })

  it('入力中の文章で上限に近づくときも警告する', () => {
    const t = [userEntry('質問'), answered(a, '答え', 7000, 100)]
    expect(contextWarnings([a], t, 'all', () => 10000)).toEqual([])
    expect(contextWarnings([a], t, 'all', () => 10000, { draft: 'あ'.repeat(1000) })).toHaveLength(1)
  })
})

describe('実行した応答には、基準に使うための見せ方が記録される', () => {
  it('記録から組み立てた呼び出しには promptView が付き、次の見込みの基準になる', async () => {
    const p = createMockProvider({ respond: () => ({ text: '答え', promptTokens: 1234, completionTokens: 56 }) })
    const r = await runSteps(buildSteps(DEFAULT_MODE, [a]), {
      runId: 'r1',
      seats: [a],
      transcript: [userEntry('質問')],
      resolveProvider: () => p,
      budgetUsd: 1,
      newId: idGen(),
    })
    expect(r.transcript[1]).toMatchObject({ promptView: 'all', usage: { promptTokens: 1234, completionTokens: 56 } })
    expect(estimateContextTokens(a, r.transcript, 'all')).toEqual({ tokens: 1290, basis: 'usage' })
  })

  it('並列の応答は own で記録される', async () => {
    const p = createMockProvider({ delayMs: 1 })
    const r = await runSteps(buildSteps(DEFAULT_MODE, [a, b]), {
      runId: 'r1',
      seats: [a, b],
      transcript: [userEntry('質問')],
      resolveProvider: () => p,
      budgetUsd: 1,
      newId: idGen(),
    })
    expect(r.transcript.slice(1).map((e) => e.promptView)).toEqual(['own', 'own'])
  })
})
