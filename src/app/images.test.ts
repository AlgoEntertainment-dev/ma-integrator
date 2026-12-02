import { describe, expect, it } from 'vitest'
import { BUNDLED_CATALOG, type ImageModel } from '../catalog'
import { createMockProvider, type AttachmentRef, type MockReply } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { IMAGE_ERRORS, ImageError, type ImageRequest } from '../providers/images'
import { createCore } from './core'
import { IMAGE_TOOL, currentImageModel, type ImagePlatform } from './images'
import type { CoreEvent } from './protocol'
import type { Conversation } from './types'

// 画像の生成の、コアの側。画像の API と置き場所は、その場の代用品。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const cheap: ImageModel = { providerId: 'openai', id: 'img-a', label: '画像A', api: 'openai-images', sizes: { square: '1024x1024', landscape: '1536x1024' }, qualities: { low: { value: 'low', price: 0.01 }, high: { value: 'high', price: 0.2 } }, edit: true }
const other: ImageModel = { providerId: 'google', id: 'img-b', label: '画像B', api: 'google-interactions', sizes: { square: '1:1' }, qualities: { low: { value: '1K', price: 0.03 } } }
const catalog = { ...BUNDLED_CATALOG, images: [cheap, other] }

function setup(options: { replies: (MockReply | string)[]; keys?: Record<string, boolean>; fail?: unknown; costUsd?: number; budgetUsd?: number }) {
  let n = 0
  const mock = createMockProvider({ respond: () => options.replies[Math.min(n++, options.replies.length - 1)], delayMs: 1 })
  const requests: ImageRequest[] = []
  const files = new Map<string, string>()
  const images: ImagePlatform = {
    generate: async (request) => {
      requests.push(request)
      if (options.fail) throw options.fail
      return { base64: `PNG-${requests.length}`, mime: 'image/png', ...(options.costUsd !== undefined ? { costUsd: options.costUsd } : {}) }
    },
    store: async (convId, name, base64) => {
      const id = `file-${files.size + 1}`
      files.set(`${convId}/${id}`, base64)
      return { id, name, kind: 'image', mime: 'image/png', size: base64.length } satisfies AttachmentRef
    },
    thumbnail: async (base64) => `data:image/jpeg;base64,thumb-of-${base64}`,
  }
  const events: CoreEvent[] = []
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      storage: memoryStorage({}),
      keyReadiness: async () => ({ locked: false, ready: options.keys ?? { openai: true, google: true } }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(catalog),
      images,
      attachments: { load: async (convId, id) => files.get(`${convId}/${id}`) ?? Promise.reject(new Error('attachment_not_found')) },
    },
    (event) => events.push(event),
  )
  const c = (): Conversation => core.getState().conversations[0]
  const start = async (): Promise<string> => {
    await core.init()
    const convId = c().id
    core.handle({ type: 'seat_update', convId, seatId: c().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    if (options.budgetUsd !== undefined) core.handle({ type: 'budget_set', convId, budgetUsd: options.budgetUsd })
    return convId
  }
  const toolResult = (i: number): { content: string; isError?: boolean } => mock.requests[i].messages.at(-1)!.toolResults![0]
  const approve = async (convId: string, allow = true): Promise<void> => {
    await until(() => (c().approvals?.length ?? 0) === 1, 'approval')
    core.handle({ type: 'tool_decide', convId, approvalId: c().approvals![0].id, allow })
  }
  return { core, mock, requests, files, events, c, start, toolResult, approve }
}

const call = (input: Record<string, unknown>, id = 'c1'): MockReply => ({ text: '', toolCalls: [{ id, name: IMAGE_TOOL, input }] })

describe('画像を作る（AI の道具 → 値段を見せて、人の承認）', () => {
  it('作る前に、値段と中身を見せる。許したら、作って、保存して、会話に小さい写しを入れる。料金は、予算に数える', async () => {
    const s = setup({ replies: [call({ prompt: '赤いりんごの絵', size: 'landscape' }), '作りました。'], costUsd: 0.012 })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '赤いりんごの絵を作って' })
    await until(() => (s.c().approvals?.length ?? 0) === 1, 'approval')
    const approval = s.c().approvals![0]
    expect(approval).toMatchObject({ tool: IMAGE_TOOL, group: 'image', priceUsd: 0.01 })
    expect(approval.canAlways).toBeUndefined()
    expect(approval.input).toContain('赤いりんごの絵')
    expect(approval.input).toContain('画像A')
    expect(approval.input).toContain('横長')
    // まだ、呼んでいない
    expect(s.requests).toHaveLength(0)

    s.core.handle({ type: 'tool_decide', convId, approvalId: approval.id, allow: true })
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.requests[0]).toMatchObject({ prompt: '赤いりんごの絵', size: 'landscape', quality: 'low', model: { id: 'img-a' }, sources: [] })
    const image = s.c().images![0]
    expect(image).toMatchObject({ id: 'img1', prompt: '赤いりんごの絵', model: '画像A', size: 'landscape', quality: 'low', costUsd: 0.012, thumb: 'data:image/jpeg;base64,thumb-of-PNG-1' })
    expect(image.estimated).toBeUndefined()
    expect(image.file).toMatchObject({ kind: 'image', name: 'img1.png' })
    expect(s.files.get(`${convId}/${image.file.id}`)).toBe('PNG-1')
    // 発言の記録から開ける。料金は、道具の記録に残る（予算にも、数える）
    const entry = s.c().entries.at(-1)!
    expect(image.entryId).toBe(entry.id)
    expect(entry.tools![0]).toMatchObject({ status: 'done', costUsd: 0.012, ref: { kind: 'image', id: 'img1' } })
    expect(s.toolResult(1).content).toContain('img1')
  })

  it('断ったら、作らない（お金も、かからない）', async () => {
    const s = setup({ replies: [call({ prompt: '犬' }), 'やめました。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '犬の絵' })
    await s.approve(convId, false)
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.requests).toHaveLength(0)
    expect(s.c().images).toBeUndefined()
  })

  it('応答に、使った量が入っていなければ、料金は、カタログの目安の値段にする', async () => {
    const s = setup({ replies: [call({ prompt: '猫', quality: 'high' }), 'はい。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '猫の絵を、高い品質で' })
    await s.approve(convId)
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.c().images![0]).toMatchObject({ quality: 'high', costUsd: 0.2, estimated: true })
  })

  it('元の画像を渡して、直す（前に作った画像の番号で頼む）', async () => {
    const s = setup({ replies: [call({ prompt: '猫' }), 'できました。', call({ prompt: '帽子をかぶせて', source: 'img1' }, 'c2'), '直しました。', call({ prompt: 'x', source: 'img9' }, 'c3'), '見つかりません。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '猫の絵' })
    await s.approve(convId)
    await until(() => s.c().runs[0].status === 'completed', 'run 1')
    s.core.handle({ type: 'send', convId, text: 'その猫に、帽子をかぶせて' })
    await until(() => (s.c().approvals?.length ?? 0) === 1, 'approval 2')
    expect(s.c().approvals![0].input).toContain('もとにする画像：img1')
    // 2回目の指示には、この会話にある画像の一覧が入っている
    expect(s.mock.requests[2].messages[0].content).toContain('- img1：猫')
    await s.approve(convId)
    await until(() => s.c().runs[1].status === 'completed', 'run 2')
    expect(s.requests[1].sources).toEqual([{ mime: 'image/png', base64: 'PNG-1' }])
    expect(s.c().images!.map((i) => [i.id, i.from])).toEqual([
      ['img1', undefined],
      ['img2', 'img1'],
    ])
    // 無い番号は、人にたずねる前に、断る
    s.core.handle({ type: 'send', convId, text: 'img9 を直して' })
    await until(() => s.c().runs[2]?.status === 'completed', 'run 3')
    expect(s.requests).toHaveLength(2)
    expect(s.toolResult(5)).toMatchObject({ isError: true })
  })
})

describe('作れないとき', () => {
  it('キーが無ければ、人にたずねる前に、そう伝える', async () => {
    const s = setup({ replies: [call({ prompt: '犬' }), 'キーが要ります。'], keys: {} })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '犬の絵' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    expect(s.c().approvals).toBeUndefined()
    expect(s.toolResult(1)).toMatchObject({ isError: true })
    expect(s.toolResult(1).content).toContain('API キー')
  })

  it('予算の上限を超える値段のものは、作らない', async () => {
    const s = setup({ replies: [call({ prompt: '犬', quality: 'high' }), '予算を超えます。'], budgetUsd: 0.05 })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '犬の絵を、高い品質で' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    expect(s.requests).toHaveLength(0)
    expect(s.toolResult(1).content).toContain('予算')
  })

  it('0.6.52：1つの返事で何枚も頼んでも、その返事で使ったぶんを引いて、予算を超える分は断る', async () => {
    const three: MockReply = {
      text: '',
      toolCalls: ['c1', 'c2', 'c3'].map((id) => ({ id, name: IMAGE_TOOL, input: { prompt: `犬${id}`, quality: 'high' } })),
    }
    const s = setup({ replies: [three, '作りました。'], budgetUsd: 0.5, costUsd: 0.2 })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '犬の絵を3枚、高い品質で' })
    await s.approve(convId)
    await until(() => s.requests.length === 1 && (s.c().approvals?.length ?? 0) === 1, 'second approval')
    s.core.handle({ type: 'tool_decide', convId, approvalId: s.c().approvals![0].id, allow: true })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    // 0.2 + 0.2 で 0.4。3枚目（0.2）は、残り 0.1 に収まらないので、人にたずねる前に断る
    expect(s.requests).toHaveLength(2)
    const results = s.mock.requests[1].messages.at(-1)!.toolResults!
    expect(results[2].content).toContain('予算')
  })

  it('その会社に断られたら、理由を、分かる言葉で返す（AI にも、画面の記録にも）', async () => {
    const s = setup({ replies: [call({ prompt: 'だめな絵' }), '作れませんでした。'], fail: new ImageError(IMAGE_ERRORS.refused, 'rejected by the safety system', 400) })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: 'だめな絵' })
    await s.approve(convId)
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.c().images).toBeUndefined()
    expect(s.toolResult(1)).toMatchObject({ isError: true })
    expect(s.toolResult(1).content).toContain('OpenAI の決まり')
    const record = s.c().entries.at(-1)!.tools![0]
    expect(record.status).toBe('error')
    expect(record.summary).toContain('断られました')
    expect(record.costUsd).toBeUndefined()
  })
})

describe('使うモデルと、画像を見る', () => {
  it('設定で選んだモデル（キーがあれば）。無ければ、勧める順で、キーがある最初のもの', () => {
    const ready = (keys: string[]) => (id: string) => keys.includes(id)
    expect(currentImageModel(catalog, {}, ready(['openai', 'google']))?.id).toBe('img-a')
    expect(currentImageModel(catalog, {}, ready(['google']))?.id).toBe('img-b')
    expect(currentImageModel(catalog, { imageModel: 'google:img-b' }, ready(['openai', 'google']))?.id).toBe('img-b')
    expect(currentImageModel(catalog, { imageModel: 'google:img-b' }, ready(['openai']))?.id).toBe('img-a')
    expect(currentImageModel(catalog, {}, ready([]))).toBeUndefined()
  })

  it('0.6.13（C・ISSUES 325）：設定が空なら、依頼の文が指す会社のモデルにする（「Gemini で」→ Google）。承認に、そのモデルと額を出す', async () => {
    const s = setup({ replies: [call({ prompt: '宝箱の正面の絵' }), '作りました。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: 'Gemini で宝箱の絵を作って' })
    await s.approve(convId)
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.requests[0].model.id).toBe('img-b')
    expect(s.c().images![0].model).toBe('画像B')
  })

  it('元の大きさの画像は、頼んだときにだけ、届く（会話に入っているのは、小さい写しだけ）', async () => {
    const s = setup({ replies: [call({ prompt: '猫' }), 'はい。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '猫の絵' })
    await s.approve(convId)
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(JSON.stringify(s.c())).not.toContain('"PNG-1"')
    s.core.handle({ type: 'image_view', convId, imageId: 'img1' })
    await until(() => s.events.some((e) => e.type === 'image_view'), 'image view')
    expect(s.events.find((e) => e.type === 'image_view')).toMatchObject({ convId, imageId: 'img1', mime: 'image/png', data: 'PNG-1' })
    // 無い番号は、何も届かない
    s.core.handle({ type: 'image_view', convId, imageId: 'img9' })
  })
})
