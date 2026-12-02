import { describe, expect, it } from 'vitest'
import { UNLIMITED } from '../engine'
import { budgetOf, COST_STEPS, effectiveLimit, limitOf, newWatches, normalizeConvLimits, REPEAT_FAIL_STEP, unlimitedItems, watchNotices } from './limits'
import { DEFAULT_SETTINGS, normalizeSettings, type Conversation, type RunRecord } from './types'

// 0.6.14：上限の「無制限」。設定と会話には -1 で残し、数えるときは Infinity。無制限でも止めず、知らせだけを出す

const settings = { ...DEFAULT_SETTINGS }

describe('上限の読み書き', () => {
  it('設定：時間・回数・道具・予算・差し戻しは、-1（無制限）をそのまま残す。ほかの数は範囲に収める', () => {
    const s = normalizeSettings({
      agentTimeLimitMin: -1,
      agentMaxTurns: -1,
      cliMaxCalls: -1,
      cliMaxMinutes: -1,
      seatToolCalls: -1,
      browserToolCalls: 99999,
      defaultBudgetUsd: -1,
      defaultMaxRejects: -1,
    })
    expect(s).toMatchObject({
      agentTimeLimitMin: UNLIMITED,
      agentMaxTurns: UNLIMITED,
      cliMaxCalls: UNLIMITED,
      cliMaxMinutes: UNLIMITED,
      seatToolCalls: UNLIMITED,
      browserToolCalls: 500,
      defaultBudgetUsd: UNLIMITED,
      defaultMaxRejects: UNLIMITED,
    })
  })

  it('設定：-1 以外の負の数や読めない値は、既定に戻す（無制限にはしない）', () => {
    const s = normalizeSettings({ seatToolCalls: 'x', defaultMaxRejects: 3 })
    expect(s.seatToolCalls).toBe(DEFAULT_SETTINGS.seatToolCalls)
    expect(s.defaultMaxRejects).toBe(3)
  })

  it('会話の上限：知らない項目と読めない値は捨てる。何も無ければ undefined', () => {
    expect(normalizeConvLimits({ agentMaxTurns: -1, seatToolCalls: 0, foo: 3, cliMaxCalls: 'x' })).toEqual({ agentMaxTurns: UNLIMITED, seatToolCalls: 1 })
    expect(normalizeConvLimits({ foo: 1 })).toBeUndefined()
    expect(normalizeConvLimits(null)).toBeUndefined()
  })

  it('会話に書いていなければ設定の値。無制限は、数えるときに Infinity', () => {
    const conv = { limits: { agentMaxTurns: UNLIMITED } }
    expect(limitOf(conv, settings, 'agentMaxTurns')).toBe(UNLIMITED)
    expect(effectiveLimit(conv, settings, 'agentMaxTurns')).toBe(Infinity)
    expect(effectiveLimit(conv, settings, 'seatToolCalls')).toBe(settings.seatToolCalls)
    expect(effectiveLimit(undefined, { ...settings, seatToolCalls: UNLIMITED }, 'seatToolCalls')).toBe(Infinity)
  })

  it('予算：無制限は Infinity、数はそのまま', () => {
    expect(budgetOf({ budgetUsd: UNLIMITED })).toBe(Infinity)
    expect(budgetOf({ budgetUsd: 2.5 })).toBe(2.5)
  })

  it('承認の画面に出す、無制限の項目', () => {
    const conv = { budgetUsd: UNLIMITED, mode: { maxRejects: UNLIMITED }, limits: { agentTimeLimitMin: UNLIMITED } } as unknown as Conversation
    expect(unlimitedItems(conv, { ...settings, browserToolCalls: UNLIMITED })).toEqual(['rejects', 'budget', 'agentTimeLimitMin', 'browserToolCalls'])
    const plain = { budgetUsd: 1, mode: { maxRejects: 2 } } as unknown as Conversation
    expect(unlimitedItems(plain, settings)).toEqual([])
  })
})

describe('知らせ（止めない。人に知らせるだけ）', () => {
  const board = (failStreak: number) => [{ taskId: 't1', status: 'rejected', failStreak }] as unknown as RunRecord['board']

  it(`同じ条件の不合格が ${REPEAT_FAIL_STEP} 回続くごとに、1 回だけ知らせる`, () => {
    expect(newWatches({ board: board(2) }, 0, false, 1)).toEqual([])
    const first = newWatches({ board: board(3) }, 0, false, 1)
    expect(first).toEqual([{ kind: 'repeat_fail', taskId: 't1', count: 3, at: 1 }])
    // もう出した知らせは、また出さない
    expect(newWatches({ board: board(3), watch: first }, 0, false, 2)).toEqual([])
    expect(newWatches({ board: board(4), watch: first }, 0, false, 2)).toEqual([])
    expect(newWatches({ board: board(6), watch: first }, 0, false, 3)).toEqual([{ kind: 'repeat_fail', taskId: 't1', count: 6, at: 3 }])
  })

  it('予算が無制限のときだけ、費用が節目を超えるたびに知らせる（同じ節目は 1 回）', () => {
    expect(newWatches({ board: [] }, 5, false, 1)).toEqual([])
    expect(newWatches({ board: [] }, 0.5, true, 1)).toEqual([])
    const one = newWatches({ board: [] }, 1.2, true, 1)
    expect(one).toEqual([{ kind: 'cost', usd: 1, at: 1 }])
    expect(newWatches({ board: [], watch: one }, 1.8, true, 2)).toEqual([])
    // 一気に増えたときは、超えたいちばん上の節目だけ
    expect(newWatches({ board: [], watch: one }, 12, true, 3)).toEqual([{ kind: 'cost', usd: 10, at: 3 }])
    expect(COST_STEPS[0]).toBe(1)
  })

  it('画面の上の知らせ：動いている実行の、閉じていない、いちばん新しいもの', () => {
    const run = (id: string, status: string, watch: RunRecord['watch']) => ({ id, status, watch }) as unknown as RunRecord
    const convs = [
      { id: 'a', runs: [run('r1', 'running', [{ kind: 'cost', usd: 1, at: 1 }, { kind: 'cost', usd: 2, at: 5 }]), run('r2', 'completed', [{ kind: 'cost', usd: 1, at: 9 }])] },
      { id: 'b', runs: [run('r3', 'running', [{ kind: 'cost', usd: 1, at: 7, noticed: true }])] },
    ] as unknown as Conversation[]
    const out = watchNotices(convs)
    expect(out).toHaveLength(1)
    expect(out[0].run.id).toBe('r1')
    expect(out[0].watch.usd).toBe(2)
  })
})
