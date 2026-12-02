import { describe, expect, it } from 'vitest'
import type { ModelInfo, Seat } from '../engine'
import { parseCatalog } from '../catalog'
import { catalogContext, filterModels, modelInfoFor, modelsForPicker, openRouterFallback, providerUsable, unseenNews } from './selectors'
import type { ModelsState, NewModel } from './types'

const ready = (list: ModelInfo[]): ModelsState => ({ status: 'ready', list })
const m = (id: string, name = id): ModelInfo => ({ id, name })

describe('モデル選びの一覧（検索・お気に入り・新着）', () => {
  const list = [m('x/gpt-large', 'GPT Large'), m('x/claude-small', 'Claude Small'), m('x/claude-large', 'Claude Large'), m('x/gemini', 'Gemini')]
  const fresh: NewModel[] = [{ providerId: 'openrouter', modelId: 'x/gemini', name: 'Gemini', seenAt: 10 }]
  const ids = (r: { rows: { model: ModelInfo }[] }): string[] => r.rows.map((x) => x.model.id)

  it('お気に入りが先。そのほかは、渡された順のまま。新着には、目印だけを付ける', () => {
    const r = filterModels(list, '', ['openrouter:x/claude-large'], fresh, 'openrouter', 10)
    expect(ids(r)).toEqual(['x/claude-large', 'x/gpt-large', 'x/claude-small', 'x/gemini'])
    expect(r.rows[0]).toMatchObject({ favorite: true, isNew: false })
    expect(r.rows[3]).toMatchObject({ favorite: false, isNew: true })
  })

  it('一覧に出すモデルは、料金を付けて、最新版を、賢い系列（料金の高い系列）から順に並べる', () => {
    const price = (id: string, perM: number): ModelInfo => ({ id, name: id, promptPrice: perM / 5_000_000, completionPrice: perM / 1_000_000 })
    const models = {
      // 各社に直接つなぐ接続先の一覧には、料金が入っていない。OpenRouter の一覧の、対応するモデルから借りる
      anthropic: ready([m('claude-haiku-4-5-20251001'), m('claude-opus-4-7'), m('claude-sonnet-4-6'), m('claude-opus-4-8')]),
      openrouter: ready([price('anthropic/claude-haiku-4.5', 5), price('anthropic/claude-opus-4.8', 25), price('anthropic/claude-opus-4.7', 25), price('anthropic/claude-sonnet-4.6', 15)]),
    }
    const picked = modelsForPicker('anthropic', models)
    expect(picked.map((x) => x.id)).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001', 'claude-opus-4-7'])
    expect(picked[0].completionPrice).toBeCloseTo(25 / 1_000_000)
    // OpenRouter の一覧は、自分の料金で並べる
    expect(modelsForPicker('openrouter', models).map((x) => x.id)).toEqual([
      'anthropic/claude-opus-4.8',
      'anthropic/claude-sonnet-4.6',
      'anthropic/claude-haiku-4.5',
      'anthropic/claude-opus-4.7',
    ])
    expect(modelsForPicker('anthropic', {})).toEqual([])
  })

  it('IDでも名前でも探せる。大文字と小文字は区別しない。空白で区切った言葉は、すべて含むものだけ', () => {
    expect(ids(filterModels(list, 'CLAUDE', [], [], 'openrouter', 10))).toEqual(['x/claude-small', 'x/claude-large'])
    expect(ids(filterModels(list, 'claude large', [], [], 'openrouter', 10))).toEqual(['x/claude-large'])
    expect(ids(filterModels(list, 'Gemini', [], [], 'openrouter', 10))).toEqual(['x/gemini'])
    expect(ids(filterModels(list, 'ない', [], [], 'openrouter', 10))).toEqual([])
  })

  it('並べる件数に上限があり、全部で何件あったかも返す', () => {
    const r = filterModels(list, '', [], [], 'openrouter', 2)
    expect(r.rows).toHaveLength(2)
    expect(r.total).toBe(4)
  })

  it('お気に入りと新着は、接続先ごとに別', () => {
    const r = filterModels(list, '', ['other:x/gpt-large'], [{ ...fresh[0], providerId: 'other' }], 'openrouter', 10)
    expect(r.rows.every((x) => !x.favorite && !x.isNew)).toBe(true)
  })

  it('お知らせに出すのは、お知らせを閉じたあとに現れたモデルだけ', () => {
    const items: NewModel[] = [
      { providerId: 'p', modelId: 'a', name: 'A', seenAt: 100 },
      { providerId: 'p', modelId: 'b', name: 'B', seenAt: 300 },
    ]
    expect(unseenNews({ items, dismissedAt: 0 }).map((n) => n.modelId)).toEqual(['a', 'b'])
    expect(unseenNews({ items, dismissedAt: 200 }).map((n) => n.modelId)).toEqual(['b'])
    expect(unseenNews({ items, dismissedAt: 300 })).toEqual([])
  })
})

describe('使える接続先と、席のモデルの情報', () => {
  it('キーが要る接続先は、キーが登録済みで、本人確認も済んでいるときだけ使える', () => {
    expect(providerUsable('openrouter', { locked: false, ready: { openrouter: true } })).toBe(true)
    expect(providerUsable('openrouter', { locked: false, ready: {} })).toBe(false)
    expect(providerUsable('openrouter', { locked: true, ready: { openrouter: true } })).toBe(false)
    expect(providerUsable('unknown-provider', { locked: false, ready: {} })).toBe(false)
  })

  it('カタログに渡すのは、取得済みのモデル一覧だけ', () => {
    const ctx = catalogContext(
      { openrouter: ready([m('x/a')]), openai: { status: 'loading', list: [m('stale')] }, google: { status: 'error', list: [] } },
      { locked: false, ready: { openrouter: true } },
    )
    expect(ctx.models.openrouter?.map((x) => x.id)).toEqual(['x/a'])
    expect(ctx.models.openai).toBeUndefined()
    expect(ctx.models.google).toBeUndefined()
    expect(ctx.usable('openrouter')).toBe(true)
    expect(ctx.usable('openai')).toBe(false)
    expect(ctx.providerOrder[0]).toBe('openrouter')
  })

  const models: Record<string, ModelsState> = {
    openrouter: ready([
      { id: 'anthropic/claude-opus-4.5', name: 'Opus', contextLength: 200000, promptPrice: 0.000005, completionPrice: 0.000025 },
      { id: 'openai/gpt-4o', name: 'GPT-4o', maxOutputTokens: 16384, promptPrice: 0.0000025, completionPrice: 0.00001 },
    ]),
    anthropic: ready([{ id: 'claude-opus-4-5-20251101', name: 'Claude Opus 4.5', contextLength: 200000, maxOutputTokens: 64000 }]),
    openai: { status: 'idle', list: [] },
  }
  const seat = (providerId: string, modelId: string): Seat => ({ id: 's', name: '席', providerId, modelId })

  it('OpenRouter の席は、一覧の情報をそのまま使う', () => {
    const info = modelInfoFor(seat('openrouter', 'openai/gpt-4o'), models)
    expect(info).toMatchObject({ promptPrice: 0.0000025, completionPrice: 0.00001, maxOutputTokens: 16384 })
    expect(info?.priceFrom).toBeUndefined()
  })

  it('直接登録の席は、自分の一覧の情報に、OpenRouter の対応するモデルの単価だけを足す', () => {
    expect(modelInfoFor(seat('anthropic', 'claude-opus-4-5-20251101'), models)).toEqual({
      id: 'claude-opus-4-5-20251101',
      name: 'Claude Opus 4.5',
      contextLength: 200000,
      maxOutputTokens: 64000,
      promptPrice: 0.000005,
      completionPrice: 0.000025,
      priceFrom: 'anthropic/claude-opus-4.5',
    })
  })

  it('自分の一覧をまだ取れていなくても、単価は分かる。対応するモデルが無ければ、単価は無しのまま', () => {
    expect(modelInfoFor(seat('openai', 'gpt-4o'), models)).toMatchObject({ id: 'gpt-4o', priceFrom: 'openai/gpt-4o' })
    expect(modelInfoFor(seat('openai', 'some-new-model'), models)).toBeUndefined()
  })
})

describe('直接つないだ呼び出しが失敗したときの、「OpenRouter 経由で試す」', () => {
  const priced = (id: string): ModelInfo => ({ id, name: id, promptPrice: 1e-6, completionPrice: 5e-6 })
  const catalog = parseCatalog({
    format: 2,
    revision: 1,
    updatedAt: '2026-11-17',
    templates: [],
  })
  const state = {
    catalog,
    models: { openrouter: ready([priced('anthropic/claude-top-9'), priced('openai/gpt-9'), priced('x-ai/grok-9')]) },
    keys: { locked: false, ready: { openrouter: true, anthropic: true, openai: true } },
  }
  const BAD = 'HTTP 400 [invalid_request_error]: max_tokens: Extra inputs are not permitted'

  it('パラメータの不一致などで失敗したら、同じモデルの OpenRouter でのIDを返す（カタログの対応を先に使う）', () => {
    expect(openRouterFallback({ providerId: 'anthropic', modelId: 'claude-top-9-20261101', error: BAD }, state)).toBe('anthropic/claude-top-9')
    // カタログに無いモデルは、料金の推定と同じ、名前の対応付けで探す
    expect(openRouterFallback({ providerId: 'openai', modelId: 'gpt-9', error: 'HTTP 404 [model_not_found]: The model does not exist' }, state)).toBe('openai/gpt-9')
    expect(openRouterFallback({ providerId: 'xai', modelId: 'grok-9', error: '想定していない応答' }, state)).toBe('x-ai/grok-9')
  })

  it('キー・残高・混雑などの失敗では出さない（OpenRouter に替えても直らないか、直し方が別にある）', () => {
    for (const error of ['HTTP 401: invalid x-api-key', 'HTTP 402: credit balance is too low', 'HTTP 429 [rate_limit_error]: slow down', 'HTTP 529 [overloaded_error]: Overloaded', 'network: connection refused']) {
      expect(openRouterFallback({ providerId: 'anthropic', modelId: 'claude-top-9-20261101', error }, state), error).toBeUndefined()
    }
  })

  it('OpenRouter のキーが使えないとき、OpenRouter に同じモデルが無いとき、もともと OpenRouter の席のときは出さない', () => {
    const failed = { providerId: 'anthropic', modelId: 'claude-top-9-20261101', error: BAD }
    expect(openRouterFallback(failed, { ...state, keys: { locked: false, ready: { anthropic: true } } })).toBeUndefined()
    expect(openRouterFallback(failed, { ...state, keys: { ...state.keys, locked: true } })).toBeUndefined()
    expect(openRouterFallback(failed, { ...state, models: { openrouter: ready([priced('openai/gpt-9')]) } })).toBeUndefined()
    expect(openRouterFallback({ providerId: 'openai', modelId: 'gpt-unknown', error: BAD }, state)).toBeUndefined()
    expect(openRouterFallback({ providerId: 'openrouter', modelId: 'openai/gpt-9', error: BAD }, state)).toBeUndefined()
    expect(openRouterFallback({ providerId: 'mock', modelId: 'm', error: BAD }, state)).toBeUndefined()
  })
})
