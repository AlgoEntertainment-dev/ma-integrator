import { describe, expect, it } from 'vitest'
import { parseCatalog, type Catalog } from '../catalog'
import { createMockProvider, type ModelInfo, type Provider } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore, type Core } from './core'
import type { CorePlatform } from './platform'
import type { CoreEvent } from './protocol'
import { adviceFor } from './selectors'
import type { Conversation } from './types'

// 「最新への追従」のテスト：モデル一覧の取り直し、新着、席の「新しい版」の知らせと切り替え、テンプレート。
// 0.5.4 から、おすすめ構成と「常に最新版を使う」（自動の切り替え）は無い。接続先はモック（開発時だけ有効な接続先）を使う。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const model = (id: string, price = 1): ModelInfo => ({ id, name: id.toUpperCase(), promptPrice: price * 1e-6, completionPrice: price * 5e-6 })

const catalogOf = (revision: number): Catalog =>
  parseCatalog({
    format: 2,
    revision,
    updatedAt: '2026-11-16',
    templates: [
      { id: 'pc', label: '賛成と反対', description: '', mode: 'debate', seats: [{ name: '賛成派', role: '賛成で' }, { name: '反対派', role: '反対で' }] },
      { id: 'wrf', label: '作成→レビュー→修正', description: '', mode: 'pipeline', seats: [{ name: '作成', role: 'a' }, { name: 'レビュー', role: 'b' }, { name: '修正', role: 'c' }] },
      { id: 'mgr', label: 'マネージャー', description: '', mode: 'manager', seats: [{ name: '責任者', role: 'a' }, { name: '作業係', role: 'b' }] },
      { id: 'mgr1', label: '1つずつ', description: '', mode: 'manager', parallel: false, seats: [{ name: '責任者', role: 'a' }, { name: '実装係', role: 'b', agent: true }] },
    ],
  })

interface Rig {
  core: Core
  events: CoreEvent[]
  storage: ReturnType<typeof memoryStorage>
  /** 接続先が返すモデル一覧を差し替える（次に取り直したときから効く） */
  setModels(list: ModelInfo[]): void
  refresh(): Promise<void>
  /** 接続先のモデル一覧を、これまでに何回取ったか */
  loads(): number
  conv(): Conversation
  seat(index?: number): Conversation['seats'][number]
}

async function rig(options: { models?: ModelInfo[]; catalog?: Catalog; stored?: Conversation[]; blobs?: Record<string, unknown> } = {}): Promise<Rig> {
  let models = options.models ?? [model('m/v1'), model('m/lite-1')]
  let loads = 0
  const mock = createMockProvider({ respond: () => ({ text: '答え', costUsd: 0.001 }), delayMs: 1 })
  const provider: Provider = {
    ...mock,
    listModels: async () => {
      loads++
      return models.map((m) => ({ ...m }))
    },
  }
  const storage = memoryStorage({ conversations: options.stored })
  for (const [name, value] of Object.entries(options.blobs ?? {})) storage.blobs.set(name, value)
  const source = bundledOnlyCatalog(options.catalog ?? catalogOf(1))
  const events: CoreEvent[] = []
  const platform: CorePlatform = {
    provider: (id) => (id === 'mock' ? provider : undefined),
    storage,
    keyReadiness: async () => ({ locked: false, ready: {} }),
    onKeysChanged: () => undefined,
    catalog: source,
  }
  const core = createCore(platform, (e) => events.push(e))
  await core.init()
  await until(() => core.getState().models.mock?.status === 'ready', 'models')
  const r: Rig = {
    core,
    events,
    storage,
    setModels: (list) => {
      models = list
    },
    refresh: async () => {
      const before = loads
      core.handle({ type: 'refresh' })
      await until(() => loads > before && core.getState().models.mock?.status === 'ready', 'refresh')
      await tick(5)
    },
    loads: () => loads,
    conv: () => core.getState().conversations[0],
    seat: (index = 0) => core.getState().conversations[0].seats[index],
  }
  return r
}

/** 最初の席に、モックのモデルを選ぶ（ユーザーが自分で選んだ席） */
function pick(r: Rig, modelId: string): void {
  r.core.handle({ type: 'seat_update', convId: r.conv().id, seatId: r.seat().id, patch: { providerId: 'mock', modelId } })
}

describe('モデル一覧の取り直しと、新着', () => {
  it('最初の取得では、どのモデルも新着にしない', async () => {
    const r = await rig()
    expect(r.core.getState().news.items).toEqual([])
  })

  it('取り直して、前回の一覧に無かったモデルが増えていたら、新着として知らせる', async () => {
    const r = await rig()
    r.setModels([model('m/v1'), model('m/lite-1'), model('m/v2')])
    await r.refresh()
    const news = r.core.getState().news
    expect(news.items.map((i) => [i.providerId, i.modelId, i.name])).toEqual([['mock', 'm/v2', 'M/V2']])
    expect(news.items[0].seenAt).toBeGreaterThan(news.dismissedAt)
    expect(r.events.some((e) => e.type === 'news')).toBe(true)
  })

  it('お知らせを閉じると、閉じた時刻を覚える（一覧での「新着」の目印は残る）', async () => {
    const r = await rig()
    r.setModels([model('m/v1'), model('m/lite-1'), model('m/v2')])
    await r.refresh()
    await tick(5)
    r.core.handle({ type: 'news_dismiss' })
    const news = r.core.getState().news
    expect(news.items).toHaveLength(1)
    expect(news.dismissedAt).toBeGreaterThanOrEqual(news.items[0].seenAt)
  })

  it('初めて見た時刻は保存され、起動し直しても新着の扱いが続く。古いものは新着から外れる', async () => {
    const now = Date.now()
    const blobs = {
      'model-seen': {
        firstSeen: { mock: { 'm/v1': 0, 'm/lite-1': 0, 'm/v2': now - 3600_000, 'm/old-news': now - 30 * 86_400_000 } },
        dismissedAt: 0,
      },
    }
    const r = await rig({ models: [model('m/v1'), model('m/lite-1'), model('m/v2'), model('m/old-news')], blobs })
    await until(() => r.core.getState().news.items.length > 0, 'news')
    expect(r.core.getState().news.items.map((i) => i.modelId)).toEqual(['m/v2'])
  })

  it('料金やコンテキスト長の変化は、取り直した一覧にそのまま反映される', async () => {
    const r = await rig()
    expect(r.core.getState().models.mock.list.find((m) => m.id === 'm/v1')?.promptPrice).toBe(1e-6)
    r.setModels([{ ...model('m/v1', 3), contextLength: 500000 }, model('m/lite-1')])
    await r.refresh()
    expect(r.core.getState().models.mock.list.find((m) => m.id === 'm/v1')).toMatchObject({ promptPrice: 3e-6, contextLength: 500000 })
  })

  it('取り直す間隔は設定で変えられる（1〜168時間に丸める）', async () => {
    const r = await rig()
    // 既定は1時間（新しいモデルを、その日のうちに使えるようにするため）
    expect(r.core.getState().settings.refreshHours).toBe(1)
    r.core.handle({ type: 'settings_update', patch: { refreshHours: 24 } })
    expect(r.core.getState().settings.refreshHours).toBe(24)
    r.core.handle({ type: 'settings_update', patch: { refreshHours: 9999 } })
    expect(r.core.getState().settings.refreshHours).toBe(168)
    r.core.handle({ type: 'settings_update', patch: { refreshHours: 0 } })
    expect(r.core.getState().settings.refreshHours).toBe(1)
  })
})

describe('新しい版（名前で見つける。切り替えは、利用者がボタンで頼んだときだけ）', () => {
  const newer = (r: Rig) => adviceFor(r.seat(), r.core.getState().models).newer

  it('一覧を取り直して、同じ系列の新しい版が出たら知らせる。勝手には切り替えない', async () => {
    const r = await rig()
    pick(r, 'm/v1')
    expect(newer(r)).toBeUndefined()
    r.setModels([model('m/v2'), model('m/v1'), model('m/lite-1')])
    await r.refresh()
    expect(newer(r)).toEqual({ modelId: 'm/v2' })
    expect(r.seat().modelId).toBe('m/v1')
    expect(r.seat().switchedFrom).toBeUndefined()
    // 実行を始めても、切り替わらない
    r.core.handle({ type: 'send', convId: r.conv().id, text: 'こんにちは' })
    await until(() => r.conv().runs[0]?.status === 'completed', 'run')
    expect(r.conv().entries.find((e) => e.seatId)?.modelId).toBe('m/v1')
    expect(r.seat().modelId).toBe('m/v1')
  })

  it('違う系列（名前の、版の番号を除いた部分が違う）は、新しい版として勧めない', async () => {
    const r = await rig({ models: [model('m/v1'), model('m/lite-1'), model('m/lite-2')] })
    pick(r, 'm/v1')
    expect(newer(r)).toBeUndefined()
    pick(r, 'm/lite-1')
    expect(newer(r)).toEqual({ modelId: 'm/lite-2' })
  })

  it('「切り替える」ボタン（seat_switch）で切り替わり、「元に戻す」で戻る', async () => {
    const r = await rig({ models: [model('m/v2'), model('m/v1'), model('m/lite-1')] })
    pick(r, 'm/v1')
    r.core.handle({ type: 'seat_switch', convId: r.conv().id, seatId: r.seat().id })
    expect(r.seat()).toMatchObject({ modelId: 'm/v2', switchedFrom: { modelId: 'm/v1', auto: false } })
    r.core.handle({ type: 'seat_switch_undo', convId: r.conv().id, seatId: r.seat().id })
    expect(r.seat().modelId).toBe('m/v1')
    expect(r.seat().switchedFrom).toBeUndefined()
  })

  it('動いている会話では、切り替えない（終わってから）。その実行は元のモデルのまま終わる', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const used: string[] = []
    const slow = createMockProvider({ respond: () => '答え' })
    let models = [model('m/v1'), model('m/lite-1')]
    const provider: Provider = {
      ...slow,
      listModels: async () => models.map((m) => ({ ...m })),
      streamChat: async (req) => {
        used.push(req.model)
        if (used.length === 1) await gate
        return { text: '答え', usage: { promptTokens: 1, completionTokens: 1 }, costUsd: 0 }
      },
    }
    const core = createCore(
      {
        provider: (id) => (id === 'mock' ? provider : undefined),
        storage: memoryStorage(),
        keyReadiness: async () => ({ locked: false, ready: {} }),
        onKeysChanged: () => undefined,
        catalog: bundledOnlyCatalog(catalogOf(1)),
      },
      () => undefined,
    )
    await core.init()
    await until(() => core.getState().models.mock?.status === 'ready')
    const conv = () => core.getState().conversations[0]
    core.handle({ type: 'seat_update', convId: conv().id, seatId: conv().seats[0].id, patch: { providerId: 'mock', modelId: 'm/v1' } })
    core.handle({ type: 'send', convId: conv().id, text: '1回目' })
    await until(() => used.length === 1, 'first call to start')

    // 実行の途中で、新しい版が出た。ボタンを押しても、切り替わらない
    models = [model('m/v2'), model('m/v1'), model('m/lite-1')]
    core.handle({ type: 'refresh' })
    await until(() => core.getState().models.mock.list.some((m) => m.id === 'm/v2'), 'models')
    core.handle({ type: 'seat_switch', convId: conv().id, seatId: conv().seats[0].id })
    expect(conv().seats[0].modelId).toBe('m/v1')

    release?.()
    await until(() => conv().runs[0].status === 'completed', 'first run')
    expect(conv().entries[1].modelId).toBe('m/v1')

    // 終わってからなら、切り替えられる。次の実行から新しい版
    core.handle({ type: 'seat_switch', convId: conv().id, seatId: conv().seats[0].id })
    core.handle({ type: 'send', convId: conv().id, text: '2回目' })
    await until(() => conv().runs[1]?.status === 'completed', 'second run')
    expect(used).toEqual(['m/v1', 'm/v2'])
    expect(conv().seats[0]).toMatchObject({ modelId: 'm/v2', switchedFrom: { modelId: 'm/v1', auto: false } })
  })

  it('ユーザーがモデルを選び直すと、切り替えの記録は消える', async () => {
    const r = await rig({ models: [model('m/v2'), model('m/v1'), model('m/lite-1')] })
    pick(r, 'm/v1')
    r.core.handle({ type: 'seat_switch', convId: r.conv().id, seatId: r.seat().id })
    expect(r.seat().switchedFrom).toBeDefined()
    pick(r, 'm/lite-1')
    expect(r.seat().modelId).toBe('m/lite-1')
    expect(r.seat().switchedFrom).toBeUndefined()
  })

  it('設定ファイル（カタログ）は、同梱の版だけを使う（外からは取りにいかない）', async () => {
    const r = await rig()
    expect(r.core.getState().catalog.revision).toBe(1)
    await r.refresh()
    expect(r.core.getState().catalog.revision).toBe(1)
  })
})

describe('役割の指示のテンプレート', () => {
  it('席の表示名と役割の指示だけを書き換える。席が足りなければ、最初の席と同じモデルで足す', async () => {
    const r = await rig()
    pick(r, 'm/v1')
    r.core.handle({ type: 'template_apply', convId: r.conv().id, templateId: 'pc' })
    const conv = r.conv()
    expect(conv.seats.map((s) => [s.name, s.role, s.modelId])).toEqual([
      ['賛成派', '賛成で', 'm/v1'],
      ['反対派', '反対で', 'm/v1'],
    ])
    expect(new Set(conv.seats.map((s) => s.id)).size).toBe(2)
    expect(conv.mode.debate).toBe(true)
  })

  it('流れ作業のテンプレートを当てはめると、役割分担（流れ作業）になる。書き換えたあとも自由に直せる', async () => {
    const r = await rig()
    pick(r, 'm/v1')
    r.core.handle({ type: 'template_apply', convId: r.conv().id, templateId: 'wrf' })
    expect(r.conv().seats.map((s) => s.name)).toEqual(['作成', 'レビュー', '修正'])
    expect(r.conv().mode).toMatchObject({ roles: 'pipeline', debate: false })
    r.core.handle({ type: 'seat_update', convId: r.conv().id, seatId: r.seat(1).id, patch: { role: '自分で書き換えた指示' } })
    expect(r.seat(1).role).toBe('自分で書き換えた指示')
  })

  it('マネージャー型のテンプレートは、テンプレートの「同時に進める」も入る（書いていなければオン）。エージェントの席があれば、レビューは自動で選ぶ', async () => {
    const r = await rig()
    pick(r, 'm/v1')
    r.core.handle({ type: 'template_apply', convId: r.conv().id, templateId: 'mgr' })
    expect(r.conv().mode).toMatchObject({ roles: 'manager', parallel: true })
    expect(r.conv().mode.autoReview).toBeFalsy()
    r.core.handle({ type: 'template_apply', convId: r.conv().id, templateId: 'mgr1' })
    expect(r.conv().mode).toMatchObject({ roles: 'manager', parallel: false, autoReview: true })
  })
})

describe('お気に入り', () => {
  it('切り替えるたびに、付いたり外れたりし、設定として保存される', async () => {
    const r = await rig()
    r.core.handle({ type: 'favorite_toggle', providerId: 'mock', modelId: 'm/v1' })
    r.core.handle({ type: 'favorite_toggle', providerId: 'mock', modelId: 'm/lite-1' })
    expect(r.core.getState().settings.favorites).toEqual(['mock:m/v1', 'mock:m/lite-1'])
    r.core.handle({ type: 'favorite_toggle', providerId: 'mock', modelId: 'm/v1' })
    expect(r.core.getState().settings.favorites).toEqual(['mock:m/lite-1'])
    await tick(5)
    expect(r.storage.settings?.favorites).toEqual(['mock:m/lite-1'])
  })
})
