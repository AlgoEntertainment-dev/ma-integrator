import { describe, expect, it } from 'vitest'
import { contextWarnings, estimateTokens } from './context'
import { createMockProvider } from './mock'
import { buildSteps, clampRejects, clampRounds, countCalls, DEFAULT_MODE, estimateRejects, LIMITS, validateRun } from './presets'
import { runSteps, type RunContextOptions } from './runner'
import { canTransitionRun, transitionRun } from './runState'
import { sumTotals } from './stats'
import { idGen, seat, seatEntry, userEntry } from './testUtil'
import type { Entry, Provider, Step } from './types'

const a = seat('a', 'アルファ')
const b = seat('b', 'ベータ')

const opts = (provider: Provider, over: Partial<RunContextOptions> = {}): RunContextOptions => ({
  runId: 'r1',
  seats: [a, b],
  transcript: [userEntry('質問')],
  resolveProvider: (id) => (id === provider.id ? provider : undefined),
  budgetUsd: 0.5,
  newId: idGen(),
  ...over,
})

const seqStep = (id: string, seatIds: string[]): Step => ({
  id,
  seatIds,
  order: 'sequential',
  context: { type: 'transcript', view: 'all' },
  kind: 'message',
})

describe('runSteps：ステップの実行', () => {
  it('1対1：モックに履歴を渡し、返事を記録に足す', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'こんにちは', costUsd: 0.01 }) })
    const events: string[] = []
    const r = await runSteps(buildSteps(DEFAULT_MODE, [a]), {
      ...opts(p, { seats: [a] }),
      events: {
        onEntryStart: (e) => events.push(`start:${e.status}`),
        onEntryDelta: (_id, d) => events.push(`delta:${d}`),
        onEntryEnd: (e) => events.push(`end:${e.status}`),
      },
    })
    expect(r.outcome).toBe('completed')
    expect(r.calls).toBe(1)
    expect(r.spentUsd).toBeCloseTo(0.01)
    const last = r.transcript[r.transcript.length - 1]
    expect(last).toMatchObject({ seatId: 'a', speakerName: 'アルファ', status: 'done', content: 'こんにちは' })
    expect(last.usage).toEqual({ promptTokens: 10, completionTokens: 5 })
    expect(last.latencyMs).toBeGreaterThanOrEqual(0)
    expect(events[0]).toBe('start:streaming')
    expect(events[events.length - 1]).toBe('end:done')
    expect(events.filter((e) => e.startsWith('delta:')).length).toBeGreaterThan(0)
    expect(p.requests[0].messages.map((m) => m.role)).toEqual(['system', 'user'])
  })

  it('出典のリンクを差し込んだ本文が返ってきたら、流れてきた本文を、それに置き換える', async () => {
    const p = createMockProvider({ respond: () => ({ text: '晴れ。', citedText: '晴れ [1](https://w.example.com/)。' }) })
    const updates: string[] = []
    const r = await runSteps(buildSteps(DEFAULT_MODE, [a]), { ...opts(p, { seats: [a] }), events: { onEntryUpdate: (e) => updates.push(e.content) } })
    expect(r.transcript.at(-1)?.content).toBe('晴れ [1](https://w.example.com/)。')
    expect(updates).toEqual(['晴れ [1](https://w.example.com/)。'])
  })

  it('順番のステップでは、あとの席が前の席の発言を見る', async () => {
    const p = createMockProvider({ respond: (_r, i) => `発言${i + 1}` })
    await runSteps([seqStep('s', ['a', 'b'])], opts(p))
    expect(JSON.stringify(p.requests[0].messages)).not.toContain('発言1')
    expect(p.requests[1].messages[1].content).toContain('[アルファ]\n発言1')
    expect(p.maxConcurrent).toBe(1)
  })

  it('同時のステップでは、全席が同じ時点の記録を見て、互いの回答を見ない', async () => {
    const p = createMockProvider({ respond: (_r, i) => `ANSWER${i + 1}`, delayMs: 1 })
    const step: Step = { ...seqStep('s', ['a', 'b']), order: 'concurrent' }
    const r = await runSteps([step], opts(p))
    expect(p.maxConcurrent).toBe(2)
    for (const req of p.requests) expect(JSON.stringify(req.messages)).not.toContain('ANSWER')
    expect(r.transcript.filter((e) => e.seatId !== null)).toHaveLength(2)
  })

  it('予算を超えたら残りのステップを止める', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'x', costUsd: 0.3 }) })
    const steps = [seqStep('1', ['a']), seqStep('2', ['b']), seqStep('3', ['a']), seqStep('4', ['b'])]
    const r = await runSteps(steps, opts(p))
    // 0.3 → 0.6（ここで 0.5 を超える）→ 3つ目以降は止める
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.calls).toBe(2)
    expect(r.spentUsd).toBeCloseTo(0.6)
  })

  it('1つのステップの途中でも、予算を超えたら次の席を呼ばない', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'x', costUsd: 0.6 }) })
    const r = await runSteps([seqStep('1', ['a', 'b'])], opts(p))
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.calls).toBe(1)
  })

  it('最後の呼び出しで予算を超えても、止めるものがなければ完了とする', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'x', costUsd: 0.6 }) })
    const r = await runSteps([seqStep('1', ['a'])], opts(p))
    expect(r.outcome).toBe('completed')
  })

  it('前半で使った額（spentUsd）を引き継いで判定する', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'x', costUsd: 0.1 }) })
    const r = await runSteps([seqStep('1', ['a'])], opts(p, { spentUsd: 0.51 }))
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.calls).toBe(0)
  })

  it('料金が分からない呼び出しは数えておく', async () => {
    const p = createMockProvider({ respond: () => 'x' })
    const r = await runSteps([seqStep('1', ['a', 'b'])], opts(p))
    expect(r.unpricedCalls).toBe(2)
    expect(r.spentUsd).toBe(0)
  })

  it('停止すると、実行中の通信をすべて中断し、残りを実行しない', async () => {
    const p = createMockProvider({ respond: () => 'とても長い返事です。'.repeat(20), delayMs: 5 })
    const ac = new AbortController()
    const step: Step = { ...seqStep('s', ['a', 'b']), order: 'concurrent' }
    const run = runSteps([step, seqStep('2', ['a'])], opts(p, { signal: ac.signal }))
    setTimeout(() => ac.abort(), 20)
    const r = await run
    expect(r.outcome).toBe('stopped')
    expect(r.calls).toBe(2)
    const made = r.transcript.filter((e) => e.seatId !== null)
    expect(made.every((e) => e.status === 'aborted')).toBe(true)
  })

  it('失敗した発言は error として残し、次の席は続ける', async () => {
    const p = createMockProvider({ respond: (_r, i) => (i === 0 ? { text: '', error: 'boom' } : 'ok') })
    const r = await runSteps([seqStep('s', ['a', 'b'])], opts(p))
    const made = r.transcript.filter((e) => e.seatId !== null)
    expect(made[0]).toMatchObject({ status: 'error', error: 'boom' })
    expect(made[1].status).toBe('done')
    expect(r.outcome).toBe('completed')
    // 失敗した発言は次の席の履歴に入らない
    expect(JSON.stringify(p.requests[1].messages)).not.toContain('boom')
  })

  it('全部の呼び出しが失敗したら failed', async () => {
    const p = createMockProvider({ respond: () => ({ text: '', error: 'boom' }) })
    const r = await runSteps([seqStep('s', ['a'])], opts(p))
    expect(r.outcome).toBe('failed')
  })

  it('プロバイダーが未設定の席は error になる', async () => {
    const p = createMockProvider({ id: 'other' })
    const r = await runSteps([seqStep('s', ['a'])], opts(p))
    expect(r.transcript[1].status).toBe('error')
    expect(r.transcript[1].error).toContain('provider_not_configured')
  })
})

describe('プリセットと上限', () => {
  it('席が1つなら、その席が1回答える', () => {
    const steps = buildSteps(DEFAULT_MODE, [a])
    expect(steps).toHaveLength(1)
    expect(steps[0].seatIds).toEqual(['a'])
    expect(countCalls(DEFAULT_MODE, [a])).toEqual({ min: 1, max: 1 })
  })

  it('席がない・モデル未選択の席があるときは実行できない', () => {
    expect(validateRun(DEFAULT_MODE, [])).toBe('no_seats')
    expect(validateRun(DEFAULT_MODE, [{ ...a, modelId: '' }])).toBe('seat_without_model')
    expect(validateRun(DEFAULT_MODE, [a])).toBeNull()
  })

  it('ラウンド数と差し戻し回数は上限の範囲に丸める', () => {
    expect(clampRounds(99)).toBe(5)
    expect(clampRounds(0)).toBe(1)
    expect(clampRounds(NaN)).toBe(2)
    expect(clampRejects(99)).toBe(99)
    expect(clampRejects(150)).toBe(99)
    // 0.6.14：-1 は「無制限」。ほかの負の数は 0
    expect(clampRejects(-3)).toBe(0)
    expect(estimateRejects(-1)).toBe(LIMITS.defaultRejects)
    expect(estimateRejects(7)).toBe(7)
    expect(clampRejects(-1)).toBe(-1)
  })
})

describe('実行の状態遷移', () => {
  it('決めた遷移だけを許す', () => {
    expect(canTransitionRun('running', 'completed')).toBe(true)
    expect(canTransitionRun('running', 'awaiting_approval')).toBe(true)
    expect(canTransitionRun('awaiting_approval', 'running')).toBe(true)
    // 完了から実行中へは、新しい「並列」の、あとからの見直しのときだけ（コアが、確かめてから戻す）
    expect(canTransitionRun('completed', 'running')).toBe(true)
    expect(canTransitionRun('completed', 'awaiting_approval')).toBe(false)
    expect(() => transitionRun('stopped', 'running')).toThrow()
  })
})

describe('コンテキスト上限の警告と合計', () => {
  it('全角は1文字1トークン、半角は4文字1トークンで見積もる', () => {
    expect(estimateTokens('あいう')).toBe(3)
    expect(estimateTokens('abcdefgh')).toBe(2)
  })

  it('上限の8割を超えた席だけ警告する。上限が不明な席は対象外', () => {
    const t: Entry[] = [userEntry('あ'.repeat(900))]
    const w = contextWarnings([a, b], t, 'all', (s) => (s.id === 'a' ? 1000 : undefined))
    expect(w.map((x) => x.seatId)).toEqual(['a'])
    expect(contextWarnings([a], t, 'all', () => 100000)).toEqual([])
  })

  it('発言の合計を出す', () => {
    const t = [
      userEntry('q'),
      seatEntry(a, 'x', { usage: { promptTokens: 10, completionTokens: 5 }, costUsd: 0.01, latencyMs: 100 }),
      seatEntry(b, 'y', { usage: { promptTokens: 20, completionTokens: 7 }, latencyMs: 50 }),
    ]
    expect(sumTotals(t)).toEqual({
      calls: 2,
      promptTokens: 30,
      completionTokens: 12,
      costUsd: 0.01,
      unpricedCalls: 1,
      estimatedCalls: 0,
      latencyMs: 150,
    })
  })
})

describe('予算の事前判定（呼び出しの最大費用）', () => {
  const c = seat('c', 'ガンマ')
  // 入力は無料、出力は1トークン 0.001ドル。出力上限 100 なら、1回の最大費用は 0.1ドル
  const info = { id: 'mock/model', name: 'm', promptPrice: 0, completionPrice: 0.001 }
  const priced = (over: Partial<RunContextOptions> = {}): Partial<RunContextOptions> => ({
    seats: [a, b, c],
    maxTokens: 100,
    modelInfo: () => info,
    ...over,
  })
  const cheap = () => createMockProvider({ respond: () => ({ text: 'x', costUsd: 0.01 }), delayMs: 1 })
  const concurrent = (seatIds: string[]): Step => ({ ...seqStep('s', seatIds), order: 'concurrent' })

  it('すべての呼び出しに出力上限（max_tokens）を付ける。既定は 4096', async () => {
    const p = cheap()
    await runSteps([seqStep('s', ['a', 'b'])], opts(p, priced()))
    expect(p.requests.map((r) => r.maxTokens)).toEqual([100, 100])
    const q = cheap()
    await runSteps([seqStep('s', ['a'])], opts(q))
    expect(q.requests[0].maxTokens).toBe(4096)
  })

  it('モデルの出力上限のほうが小さければ、そちらを使う', async () => {
    const p = cheap()
    await runSteps([seqStep('s', ['a'])], opts(p, priced({ modelInfo: () => ({ ...info, maxOutputTokens: 40 }) })))
    expect(p.requests[0].maxTokens).toBe(40)
  })

  it('同時に走る呼び出しの最大費用の合計が予算に収まらなければ、収まらない分は始めない', async () => {
    const p = cheap()
    // 予算 0.25：0.1 + 0.1 は収まるが、3つ目の 0.1 は収まらない
    const r = await runSteps([concurrent(['a', 'b', 'c'])], opts(p, priced({ budgetUsd: 0.25 })))
    expect(p.requests).toHaveLength(2)
    expect(p.maxConcurrent).toBe(2)
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.calls).toBe(2)
    expect(r.budgetBlock?.seatName).toBe('ガンマ')
    expect(r.budgetBlock?.maxCostUsd).toBeCloseTo(0.1)
    expect(r.budgetBlock?.remainingUsd).toBeCloseTo(0.05)
    // 実際に使った額は上限を超えていない
    expect(r.spentUsd).toBeLessThanOrEqual(0.25)
  })

  it('ちょうど収まる呼び出しは始める', async () => {
    const p = cheap()
    const r = await runSteps([concurrent(['a', 'b', 'c'])], opts(p, priced({ budgetUsd: 0.3 })))
    expect(r.outcome).toBe('completed')
    expect(r.calls).toBe(3)
  })

  it('終わった呼び出しの予約は外れ、実際にかかった額だけが引かれる', async () => {
    const p = cheap()
    // 予算 0.15：同時には1つしか走れないが、順番なら、実費 0.01 ずつなので4回とも収まる
    const steps = [seqStep('1', ['a', 'b']), seqStep('2', ['a', 'b'])]
    const r = await runSteps(steps, opts(p, priced({ budgetUsd: 0.15 })))
    expect(r.outcome).toBe('completed')
    expect(r.calls).toBe(4)
    expect(r.spentUsd).toBeCloseTo(0.04)
  })

  it('入力トークンの見積もり×入力単価も、最大費用に入る', async () => {
    const p = cheap()
    const long = [userEntry('あ'.repeat(1000))]
    const expensiveInput = { ...info, promptPrice: 0.001, completionPrice: 0 }
    const r = await runSteps(
      [seqStep('s', ['a'])],
      opts(p, priced({ transcript: long, modelInfo: () => expensiveInput, budgetUsd: 0.5 })),
    )
    // 入力だけで 1ドル前後の見込みなので、1回も呼ばない
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.calls).toBe(0)
    expect(p.requests).toHaveLength(0)
    expect(r.budgetBlock?.maxCostUsd).toBeGreaterThan(1)
  })

  it('一度収まらなかったら、あとの呼び出しも始めない', async () => {
    const p = cheap()
    const steps = [concurrent(['a', 'b', 'c']), seqStep('2', ['a'])]
    const r = await runSteps(steps, opts(p, priced({ budgetUsd: 0.25 })))
    expect(r.calls).toBe(2)
    expect(r.outcome).toBe('budget_exceeded')
  })

  it('単価が分からないモデルは事前判定ができないので、これまでどおり呼ぶ', async () => {
    const p = cheap()
    const r = await runSteps([concurrent(['a', 'b', 'c'])], opts(p, { seats: [a, b, c], budgetUsd: 0.001, maxTokens: 100 }))
    expect(r.calls).toBe(3)
  })
})

describe('料金の推定（提供元が料金を返さないとき）', () => {
  const info = { id: 'mock/model', name: 'm', promptPrice: 0.00001, completionPrice: 0.00002 }
  // 料金なしで、使用量（入力10・出力5トークン）だけを返すモック
  const noCost = () => createMockProvider({ respond: () => 'x' })

  it('応答のトークン数×単価で計算し、「推定」の印を付ける', async () => {
    const r = await runSteps([seqStep('s', ['a'])], opts(noCost(), { modelInfo: () => info, maxTokens: 100 }))
    const entry = r.transcript[1]
    expect(entry.costUsd).toBeCloseTo(10 * 0.00001 + 5 * 0.00002)
    expect(entry.costEstimated).toBe(true)
    expect(r.unpricedCalls).toBe(0)
    expect(r.spentUsd).toBeCloseTo(0.0002)
  })

  it('提供元が料金を返したときは、その額を使い、「推定」にしない', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'x', costUsd: 0.5 }) })
    const r = await runSteps([seqStep('s', ['a'])], opts(p, { modelInfo: () => info, maxTokens: 100, budgetUsd: 10 }))
    expect(r.transcript[1].costUsd).toBe(0.5)
    expect(r.transcript[1].costEstimated).toBeUndefined()
  })

  it('単価が分からなければ、料金は不明のまま', async () => {
    const r = await runSteps([seqStep('s', ['a'])], opts(noCost(), { modelInfo: () => ({ id: 'm', name: 'm' }) }))
    expect(r.transcript[1].costUsd).toBeUndefined()
    expect(r.unpricedCalls).toBe(1)
  })

  it('推定した料金も予算の判定に入る', async () => {
    const pricey = { ...info, promptPrice: 0, completionPrice: 0.04 }
    // 出力5トークン×0.04 = 1回 0.2ドル。予算 0.5 で、3回目の前に 0.4 使っている
    const p = noCost()
    const steps = [seqStep('1', ['a']), seqStep('2', ['b']), seqStep('3', ['a']), seqStep('4', ['b'])]
    const r = await runSteps(steps, opts(p, { modelInfo: () => pricey, maxTokens: 5, budgetUsd: 0.5 }))
    expect(r.calls).toBe(2)
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.spentUsd).toBeCloseTo(0.4)
  })

  it('合計では、推定の回数を数える', () => {
    const t = [
      seatEntry(a, 'x', { costUsd: 0.01 }),
      seatEntry(b, 'y', { costUsd: 0.02, costEstimated: true }),
      seatEntry(b, 'z'),
    ]
    expect(sumTotals(t)).toMatchObject({ costUsd: 0.03, estimatedCalls: 1, unpricedCalls: 1 })
  })
})
