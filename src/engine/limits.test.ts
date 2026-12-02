import { describe, expect, it } from 'vitest'
import { createMockProvider } from './mock'
import { LIMITS } from './presets'
import { costOfUsage, runSteps, type RunContextOptions } from './runner'
import { idGen, seat, userEntry } from './testUtil'
import type { ModelInfo, Provider, Step } from './types'

// キャッシュの単価での料金と、出力上限の「自動」（モデルごとの目安。予算に合わせて、下げる）。

const a = seat('a', 'アルファ')
const b = seat('b', 'ベータ')
const c = seat('c', 'ガンマ')

const opts = (provider: Provider, over: Partial<RunContextOptions> = {}): RunContextOptions => ({
  runId: 'r1',
  seats: [a, b, c],
  transcript: [userEntry('質問')],
  resolveProvider: (id) => (id === provider.id ? provider : undefined),
  budgetUsd: 0.5,
  newId: idGen(),
  ...over,
})
const step = (seatIds: string[], order: Step['order'] = 'sequential'): Step => ({ id: 's', seatIds, order, context: { type: 'transcript', view: 'all' }, kind: 'message' })

describe('キャッシュの読み書きを、それぞれの単価で数える', () => {
  const info = { promptPrice: 3e-6, completionPrice: 15e-6, cacheReadPrice: 0.3e-6, cacheWritePrice: 3.75e-6 }

  it('入力のうち、読んだ分は安く、書いた分は高く、残りは、ふつうの単価', () => {
    const usage = { promptTokens: 10_000, completionTokens: 1000, cacheReadTokens: 6000, cacheWriteTokens: 3000 }
    expect(costOfUsage(usage, info)).toBeCloseTo((1000 * 3 + 6000 * 0.3 + 3000 * 3.75 + 1000 * 15) / 1e6, 10)
    // キャッシュが無ければ、前と同じ
    expect(costOfUsage({ promptTokens: 10_000, completionTokens: 1000 }, info)).toBeCloseTo((10_000 * 3 + 1000 * 15) / 1e6, 10)
  })

  it('キャッシュの単価が分からなければ、ふつうの入力と同じ単価で数える（安く見積もらない）', () => {
    const usage = { promptTokens: 10_000, completionTokens: 0, cacheReadTokens: 6000 }
    expect(costOfUsage(usage, { promptPrice: 3e-6, completionPrice: 15e-6 })).toBeCloseTo((10_000 * 3) / 1e6, 10)
  })

  it('おかしな数（入力より多いキャッシュ）でも、負の料金には、ならない', () => {
    expect(costOfUsage({ promptTokens: 100, completionTokens: 0, cacheReadTokens: 500, cacheWriteTokens: 500 }, info)).toBeCloseTo(100 * 0.3e-6, 12)
  })

  it('発言の料金に、キャッシュの単価が効く', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'はい', promptTokens: 10_000, completionTokens: 100, cacheReadTokens: 9000 }) })
    const r = await runSteps([step(['a'])], opts(p, { modelInfo: () => ({ id: 'm', name: 'm', ...info }) }))
    const entry = r.transcript.at(-1)!
    expect(entry.usage).toEqual({ promptTokens: 10_000, completionTokens: 100, cacheReadTokens: 9000 })
    expect(entry.costUsd).toBeCloseTo((1000 * 3 + 9000 * 0.3 + 100 * 15) / 1e6, 10)
  })
})

describe('出力上限：「自動」（モデルごとの目安）', () => {
  // 出力 1トークン 0.00001 ドル（100万トークン 10 ドル）。入力は、ほぼ 0
  const info: ModelInfo = { id: 'm', name: 'm', promptPrice: 0, completionPrice: 1e-5 }
  const auto = (over: Partial<RunContextOptions> = {}): Partial<RunContextOptions> => ({ modelInfo: () => info, autoMaxTokens: () => 16_000, ...over })
  const provider = (): ReturnType<typeof createMockProvider> => createMockProvider({ respond: () => ({ text: 'はい' }) })

  it('設定で数を決めていれば、その数（前と同じ）。決めていなければ、モデルごとの目安', async () => {
    const fixed = provider()
    await runSteps([step(['a'])], opts(fixed, auto({ maxTokens: 2000 })))
    expect(fixed.requests[0].maxTokens).toBe(2000)
    const p = provider()
    await runSteps([step(['a'])], opts(p, auto({ autoMaxTokens: (s) => (s.id === 'a' ? 16_000 : 8192) })))
    expect(p.requests[0].maxTokens).toBe(16_000)
    // どちらも無ければ、アプリの決まりの値
    const none = provider()
    await runSteps([step(['a'])], opts(none, { modelInfo: () => info }))
    expect(none.requests[0].maxTokens).toBe(LIMITS.defaultMaxTokens)
  })

  it('モデルの上限のほうが小さければ、そちら', async () => {
    const p = provider()
    await runSteps([step(['a'])], opts(p, auto({ modelInfo: () => ({ ...info, maxOutputTokens: 4000 }) })))
    expect(p.requests[0].maxTokens).toBe(4000)
  })

  it('残りの予算に収まらないときは、収まるところまで、上限を下げて呼ぶ（お金は、予算で守る）', async () => {
    // 16,000 トークンの最大費用は 0.16 ドル。予算は 0.05 ドル → 5,000 トークンまで
    const p = provider()
    const r = await runSteps([step(['a'])], opts(p, auto({ budgetUsd: 0.05 })))
    expect(r.outcome).toBe('completed')
    expect(p.requests[0].maxTokens).toBe(5000)
    // 下げたことは、発言の記録に残る（途中で切れたときに、理由を出せるように）
    expect(r.transcript.at(-1)!.outputCap).toBe(5000)
    // 下げなかったときは、残らない
    const q = provider()
    const full = await runSteps([step(['a'])], opts(q, auto({ budgetUsd: 1 })))
    expect(full.transcript.at(-1)!.outputCap).toBeUndefined()
  })

  it('下げても、決まった下限（1,024）に届かなければ、始めない', async () => {
    const p = provider()
    const r = await runSteps([step(['a'])], opts(p, auto({ budgetUsd: 0.005 })))
    expect(p.requests).toHaveLength(0)
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.budgetBlock?.seatName).toBe('アルファ')
  })

  it('設定で数を決めているときは、下げない（収まらなければ、始めない。前と同じ）', async () => {
    const p = provider()
    const r = await runSteps([step(['a'])], opts(p, auto({ maxTokens: 16_000, budgetUsd: 0.05 })))
    expect(p.requests).toHaveLength(0)
    expect(r.outcome).toBe('budget_exceeded')
  })

  it('同時に呼ぶ席があるときは、残りの予算を、席の数で分ける（先の席が、全部を取らない）', async () => {
    // 予算 0.09 ドルを、3席で分ける → 1席 0.03 ドル ＝ 3,000 トークンずつ
    const p = provider()
    const r = await runSteps([step(['a', 'b', 'c'], 'concurrent')], opts(p, auto({ budgetUsd: 0.09 })))
    expect(r.outcome).toBe('completed')
    expect(p.requests.map((q) => q.maxTokens)).toEqual([3000, 3000, 3000])
    // 予算に余裕があれば、どの席も、目安のまま
    const q = provider()
    await runSteps([step(['a', 'b', 'c'], 'concurrent')], opts(q, auto({ budgetUsd: 1 })))
    expect(q.requests.map((x) => x.maxTokens)).toEqual([16_000, 16_000, 16_000])
  })

  it('単価が分からないモデルは、目安のまま呼ぶ（予算の判定は、できない）', async () => {
    const p = provider()
    await runSteps([step(['a'])], opts(p, { autoMaxTokens: () => 16_000, modelInfo: () => ({ id: 'm', name: 'm' }), budgetUsd: 0.001 }))
    expect(p.requests[0].maxTokens).toBe(16_000)
  })
})
