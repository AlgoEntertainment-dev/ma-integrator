import { describe, expect, it } from 'vitest'
import type { ModelInfo } from '../engine'
import { createProvider, PROVIDER_META, providerMeta } from '../providers'
import bundledJson from '../../catalog/catalog.json'
import { BUNDLED_CATALOG, newerByName, parseCatalog, reviewerChoices, seatAdvice, splitModelName, templatesFor, withBuiltins, type CatalogContext } from './index'

const m = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ id, name: id, ...extra })

describe('同梱のカタログ（0.5.4 から、アプリに入れた1つのファイルだけ）', () => {
  it('検査を通り、テンプレートと、画像・生成の道具の一覧が入っている', () => {
    expect(BUNDLED_CATALOG.revision).toBeGreaterThanOrEqual(1)
    expect(templatesFor(BUNDLED_CATALOG, 'debate').length).toBeGreaterThan(0)
    expect(templatesFor(BUNDLED_CATALOG, 'pipeline').length).toBeGreaterThan(0)
    expect(templatesFor(BUNDLED_CATALOG, 'manager').length).toBeGreaterThan(0)
    expect(BUNDLED_CATALOG.images?.length).toBeGreaterThan(0)
    expect(BUNDLED_CATALOG.generators?.length).toBeGreaterThan(0)
  })

  it('おすすめ構成・系列・新着の一覧は、もう持たない。テンプレートは、モデルを決め打ちにしない（席の名前と役割だけ）', () => {
    const raw = bundledJson as Record<string, unknown>
    for (const gone of ['families', 'presets', 'arrivals']) expect(raw).not.toHaveProperty(gone)
    for (const tpl of withBuiltins(BUNDLED_CATALOG).templates) {
      for (const seat of tpl.seats) {
        expect(Object.keys(seat).every((k) => ['name', 'role', 'webSearch', 'agent', 'reviewer'].includes(k)), `${tpl.id}:${seat.name}`).toBe(true)
      }
    }
  })

  it('テンプレートの「同時に進める」を読む', () => {
    const c = parseCatalog({ format: 2, revision: 1, updatedAt: '2026-11-19', templates: [{ id: 'tm', label: 'チーム', description: '', mode: 'manager', parallel: false, seats: [{ name: 'マネージャー', role: 'a' }] }] })
    expect(c.templates[0].parallel).toBe(false)
    expect(BUNDLED_CATALOG.templates.every((tpl) => tpl.parallel === undefined || typeof tpl.parallel === 'boolean')).toBe(true)
  })
})

describe('「別の会社のレビュー」の候補（利用者が選んだものだけ）', () => {
  const context = (keys: string[], cli: string[] = [], billing: ModelInfo['billing'] = 'plan'): CatalogContext => ({
    models: { cli: cli.map((id) => m(id, { billing })) },
    usable: (p) => keys.includes(p),
    providerOrder: ['openai', 'anthropic', 'google', 'openrouter'],
  })
  const seats = [
    { providerId: 'openai', modelId: 'gpt-t' },
    { providerId: 'google', modelId: 'gemini-h' },
    { providerId: 'anthropic', modelId: 'claude-s' },
    { providerId: 'anthropic', modelId: 'claude-o' },
  ]

  it('この会話の席のモデル（キーが使えるもの）から、会社ごとに1つ選ぶ（同じ会社は、最初の席だけ）', () => {
    expect(reviewerChoices(seats, context(['openai', 'google', 'anthropic']))).toEqual([
      { providerId: 'openai', modelId: 'gpt-t', vendor: 'openai' },
      { providerId: 'google', modelId: 'gemini-h', vendor: 'google' },
      { providerId: 'anthropic', modelId: 'claude-s', vendor: 'anthropic' },
    ])
    // OpenRouter 経由でも、会社はモデルを作った会社
    expect(reviewerChoices([{ providerId: 'openrouter', modelId: 'anthropic/claude-s' }], context(['openrouter']))).toEqual([
      { providerId: 'openrouter', modelId: 'anthropic/claude-s', vendor: 'anthropic' },
    ])
    // キーの無い席は、候補にしない。アプリが、席に無いモデルを足すことはない
    expect(reviewerChoices(seats, context([]))).toEqual([])
    expect(reviewerChoices([], context(['openai', 'google', 'anthropic']))).toEqual([])
  })

  it('ログインしてある CLI は、既定のモデル（無印）を候補にする', () => {
    expect(reviewerChoices([], context([], ['claude', 'claude:opus', 'codex']))).toEqual([
      { providerId: 'cli', modelId: 'claude', vendor: 'anthropic' },
      { providerId: 'cli', modelId: 'codex', vendor: 'openai' },
    ])
  })

  it('0.6.52：API キーでログインした CLI・払い方の分からない CLI は、自動の候補にしない', () => {
    expect(reviewerChoices([], context([], ['claude', 'codex'], 'key'))).toEqual([])
    expect(reviewerChoices([], context([], ['claude', 'codex'], 'unknown'))).toEqual([])
    // 払い方を知らせない前の版のエンジン：定額と言い切れないので、候補にしない
    const old: CatalogContext = { models: { cli: [m('claude'), m('codex')] }, usable: () => false, providerOrder: [] }
    expect(reviewerChoices([], old)).toEqual([])
  })
})

describe('カタログの検査', () => {
  const base = { format: 2, revision: 1, updatedAt: '2026-01-01', templates: [] }

  it('文字列（JSON）でも、オブジェクトでも読める', () => {
    expect(parseCatalog(JSON.stringify(base)).revision).toBe(1)
    expect(parseCatalog(base).templates).toEqual([])
  })

  it('形が違うものは断る。前の書式（系列とおすすめ構成のあるもの）も断る', () => {
    expect(() => parseCatalog('not json')).toThrow()
    expect(() => parseCatalog({ ...base, format: 1 })).toThrow('unsupported format')
    expect(() => parseCatalog({ ...base, revision: 0 })).toThrow('bad revision')
    expect(() => parseCatalog({ format: 2, revision: 1, updatedAt: '2026-01-01' })).toThrow('missing templates')
    expect(() => parseCatalog({ ...base, templates: [{ id: 't', label: 'T', description: '', mode: 'x', seats: [{ name: 'a', role: '' }] }] })).toThrow('bad template mode')
  })

  it('知らない項目は捨てる（スクリプトや、モデルの決め打ちを紛れ込ませない）', () => {
    const c = parseCatalog({
      ...base,
      evil: '<script>',
      families: [{ id: 'f', label: 'F', models: [{ ids: { openrouter: 'x/a' } }] }],
      presets: [{ id: 'p' }],
      templates: [{ id: 't', label: 'T', description: '', mode: 'debate', seats: [{ name: 'a', role: '', modelId: 'x/a', extra: 1 }] }],
    })
    expect(Object.keys(c).sort()).toEqual(['format', 'revision', 'templates', 'updatedAt'])
    expect(JSON.stringify(c)).not.toContain('<script>')
    expect(JSON.stringify(c)).not.toContain('x/a')
    expect(JSON.stringify(c)).not.toContain('extra')
  })

  it('カタログからは、接続先も、キーを送る宛先も変えられない', () => {
    const before = JSON.stringify(PROVIDER_META)
    const c = parseCatalog({
      ...base,
      providers: [{ id: 'evil', label: 'Evil', baseUrl: 'https://evil.example', auth: 'bearer', endpoints: { chat: '/chat/completions', models: '/models' } }],
      openaiCompatible: [{ id: 'openai', baseUrl: 'https://evil.example' }],
      endpoints: { openai: 'https://evil.example/v1/responses' },
    })
    expect(JSON.stringify(c)).not.toContain('evil.example')
    expect(JSON.stringify(PROVIDER_META)).toBe(before)
    expect(providerMeta('evil')).toBeUndefined()
    expect(providerMeta('openai')?.host).toBe('api.openai.com')
    expect(createProvider('evil', () => fetch)).toBeUndefined()
  })
})

describe('モデルの名前を、系列と版に分ける', () => {
  it('版の番号と日付を除いた名前が、系列', () => {
    expect(splitModelName('claude-sonnet-4-5')).toEqual({ stem: 'claude-sonnet', version: [4, 5], dated: false })
    expect(splitModelName('claude-3-5-sonnet-20241022')).toEqual({ stem: 'claude-sonnet', version: [3, 5], dated: true })
    expect(splitModelName('gpt-5.1')).toEqual({ stem: 'gpt', version: [5, 1], dated: false })
    expect(splitModelName('gpt-5-2025-08-07')).toEqual({ stem: 'gpt', version: [5], dated: true })
    expect(splitModelName('gemini-2.0-flash-001')).toEqual({ stem: 'gemini-flash', version: [2, 0], dated: true })
    expect(splitModelName('anthropic/claude-opus-5.5')).toEqual({ stem: 'anthropic-claude-opus', version: [5, 5], dated: false })
    // 文字のあとに付いた数字は、版（qwen3・o4）。数字が先のもの（4o）は、名前の一部
    expect(splitModelName('o4-mini')).toEqual({ stem: 'o-mini', version: [4], dated: false })
    expect(splitModelName('gpt-4o')).toBeUndefined()
    // 版の番号が無い名前は、分けられない（いつも最新を指す名前など）
    expect(splitModelName('mistral-large-latest')).toBeUndefined()
    expect(splitModelName('claude:sonnet')).toBeUndefined()
  })
})

describe('席のモデルについてのお知らせ（新しい版は、名前で見つける）', () => {
  const NOW = Date.parse('2026-11-16T00:00:00Z')
  const seat = (modelId: string, providerId = 'anthropic') => ({ providerId, modelId })
  const list = [m('claude-opus-5'), m('claude-opus-5-5'), m('claude-sonnet-5-5'), m('claude-haiku-5-5')]

  it('同じ系列の、いちばん新しい版を知らせる。違う系列は勧めない', () => {
    expect(seatAdvice(seat('claude-opus-5'), list, NOW)).toEqual({ removed: false, newer: { modelId: 'claude-opus-5-5' } })
    expect(seatAdvice(seat('claude-opus-5-5'), list, NOW)).toEqual({ removed: false })
    expect(seatAdvice(seat('claude-sonnet-5-5'), list, NOW)).toEqual({ removed: false })
    // 2つ前の版からでも、いちばん新しい版
    expect(newerByName('claude-opus-4-1', [...list, m('claude-opus-4-1')])).toBe('claude-opus-5-5')
  })

  it('いちばん新しい版の名前が2つ以上あれば、日付の無い名前が1つだけのときだけ勧める。決められなければ勧めない（「新着」の印だけ）', () => {
    expect(newerByName('gpt-5', [m('gpt-5'), m('gpt-5.1'), m('gpt-5.1-2026-01-01')])).toBe('gpt-5.1')
    expect(newerByName('gpt-5', [m('gpt-5'), m('gpt-5.1-2026-01-01'), m('gpt-5.1-2026-02-01')])).toBeUndefined()
    // 名前に版の番号が無いもの（いつも最新を指す名前）には、勧めない
    expect(newerByName('mistral-large-latest', [m('mistral-large-latest'), m('mistral-large-3')])).toBeUndefined()
    // 同じ版の、日付違いは、新しい版ではない
    expect(newerByName('gpt-5', [m('gpt-5'), m('gpt-5-2026-01-01')])).toBeUndefined()
  })

  it('一覧から消えたモデルを使っていたら知らせる。一覧をまだ取得できていないときは判断しない', () => {
    expect(seatAdvice(seat('claude-opus-4-1'), list, NOW)).toEqual({ removed: true, newer: { modelId: 'claude-opus-5-5' } })
    expect(seatAdvice(seat('x-unknown'), list, NOW)).toEqual({ removed: true })
    expect(seatAdvice(seat('claude-opus-5'), undefined, NOW)).toEqual({ removed: false })
    expect(seatAdvice(seat(''), list, NOW)).toEqual({ removed: false })
  })

  it('提供終了が近い（90日以内）と知らせる。日付は、提供元の一覧のもの', () => {
    const soon = list.map((x) => (x.id === 'claude-haiku-5-5' ? { ...x, expiresAt: '2026-12-11' } : x))
    expect(seatAdvice(seat('claude-haiku-5-5'), soon, NOW).retiresOn).toBe('2026-12-11')
    const far = list.map((x) => (x.id === 'claude-haiku-5-5' ? { ...x, expiresAt: '2027-12-01' } : x))
    expect(seatAdvice(seat('claude-haiku-5-5'), far, NOW).retiresOn).toBeUndefined()
  })
})
