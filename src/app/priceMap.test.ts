import { describe, expect, it } from 'vitest'
import type { ModelInfo } from '../engine'
import { matchOpenRouterModel } from './priceMap'

const m = (id: string, promptPrice?: number, completionPrice?: number): ModelInfo => ({
  id,
  name: id,
  promptPrice,
  completionPrice,
})

// 実際の OpenRouter の一覧にあるIDの形（"." 区切り、":batch" などの変種、日付つき）をまねた価格表
const table: ModelInfo[] = [
  m('anthropic/claude-opus-4.5', 0.000005, 0.000025),
  m('anthropic/claude-opus-4.5:batch', 0.0000025, 0.0000125),
  m('anthropic/claude-sonnet-5', 0.000002, 0.00001),
  m('openai/gpt-4o', 0.0000025, 0.00001),
  m('openai/gpt-4o-2024-08-06', 0.0000025, 0.00001),
  m('openai/gpt-4o-2024-05-13', 0.000005, 0.000015),
  m('openai/gpt-5.5', 0.000003, 0.000012),
  m('openai/gpt-5.5:batch', 0.0000015, 0.000006),
  m('google/gemini-2.5-flash', 0.0000003, 0.0000025),
  m('google/gemma-4-31b-it:free', 0, 0),
  m('google/unpriced-model'),
  m('meta/llama-x', 0.000001, 0.000001),
]

describe('各社のモデルIDと OpenRouter のモデルIDの対応付け', () => {
  it('接頭辞を付けて、そのまま一致するものを選ぶ', () => {
    expect(matchOpenRouterModel('openai', 'gpt-4o', table)?.id).toBe('openai/gpt-4o')
    expect(matchOpenRouterModel('google', 'gemini-2.5-flash', table)?.id).toBe('google/gemini-2.5-flash')
    expect(matchOpenRouterModel('anthropic', 'claude-sonnet-5', table)?.id).toBe('anthropic/claude-sonnet-5')
  })

  it('"." と "-" の表記の違いを吸収する', () => {
    expect(matchOpenRouterModel('anthropic', 'claude-opus-4-5', table)?.id).toBe('anthropic/claude-opus-4.5')
    expect(matchOpenRouterModel('openai', 'gpt-5.5', table)?.id).toBe('openai/gpt-5.5')
  })

  it('日付つきのIDは、同じ日付のものがあればそれを、無ければ日付を外したものを選ぶ', () => {
    // 同じ日付のものがある：日付なしの現行版とは単価が違うので、取り違えない
    expect(matchOpenRouterModel('openai', 'gpt-4o-2024-05-13', table)?.promptPrice).toBe(0.000005)
    // 同じ日付のものが無い：日付を外して探す
    expect(matchOpenRouterModel('anthropic', 'claude-opus-4-5-20251101', table)?.id).toBe('anthropic/claude-opus-4.5')
  })

  it('":batch" や ":free" などの別料金の変種は使わない', () => {
    expect(matchOpenRouterModel('openai', 'gpt-5.5', table)?.promptPrice).toBe(0.000003)
    expect(matchOpenRouterModel('google', 'gemma-4-31b-it', table)).toBeUndefined()
  })

  it('対応が取れないモデルは undefined（不明のまま）', () => {
    expect(matchOpenRouterModel('openai', 'text-embedding-3-small', table)).toBeUndefined()
    expect(matchOpenRouterModel('anthropic', 'claude-opus-latest', table)).toBeUndefined()
    expect(matchOpenRouterModel('google', 'unpriced-model', table)).toBeUndefined()
    expect(matchOpenRouterModel('openai', '', table)).toBeUndefined()
    expect(matchOpenRouterModel('openai', 'gpt-4o', [])).toBeUndefined()
  })

  it('対応付けの対象でない接続先（OpenRouter 自身など）には使わない', () => {
    expect(matchOpenRouterModel('openrouter', 'meta/llama-x', table)).toBeUndefined()
    expect(matchOpenRouterModel('mock', 'gpt-4o', table)).toBeUndefined()
  })

  it('候補が2つ以上あって決められないときは採用しない', () => {
    const dup = [...table, m('openai/gpt-5-5', 0.1, 0.1)]
    expect(matchOpenRouterModel('openai', 'gpt-5.5', dup)).toBeUndefined()
  })
})
