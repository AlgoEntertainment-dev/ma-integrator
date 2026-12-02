import { describe, expect, it } from 'vitest'
import { BUNDLED_CATALOG, BUNDLED_GEN_MODELS, BUNDLED_IMAGE_MODELS, genPrice, genSeconds, parseGenModels, tripoCredits, type GenModel, type ImageModel } from '../catalog'
import { createMockProvider, hasAbility, imagePlaces, needGaps, normalizeNeed, parsePlan, plannedMedia, seatCard, type AttachmentRef, type MockReply, type Seat } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore } from './core'
import { GEN_TOOL, nextMediaId, readTripoChoice, tripoPreview, type GenPlatform, type GenRunRequest } from './generators'
import { IMAGE_TOOL, type ImagePlatform } from './images'
import { mediaEstimates } from './managerView'
import type { Conversation } from './types'

// 生成の道具（音楽・3D・動画と、Rust 側で作る画像）の、コアの側。Rust 側と描画は、その場の代用品。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const lyria: GenModel = { kind: 'music', providerId: 'google', service: 'google-lyria', id: 'lyria-3-clip-preview', label: 'Lyria 3 Clip', price: 0.04, per: 'call', fixedSeconds: 30, license: 'SynthID が入ります' }
const eleven: GenModel = { kind: 'music', providerId: 'elevenlabs', service: 'elevenlabs-music', id: 'music_v1', label: 'ElevenLabs Music', price: 0.0025, per: 'second', seconds: { min: 10, max: 180, default: 30 }, license: '有料のプランで商用可' }
const tripo: GenModel = { kind: '3d', providerId: 'tripo', service: 'tripo', id: 'v3.1-20260211', label: 'Tripo 3.1', price: 0.2, per: 'call', license: '有料のプランで所有' }
const grokVideo: GenModel = { kind: 'video', providerId: 'xai', service: 'xai-video', id: 'grok-imagine-video-1.5', label: 'Grok Video', price: 0.08, per: 'second', seconds: { min: 1, max: 15, default: 6 }, license: 'xAI の規約' }
const recraft: ImageModel = { providerId: 'recraft', id: 'recraftv3_vector', label: 'Recraft SVG', api: 'gen', service: 'recraft', sizes: { square: '1024x1024' }, qualities: { low: { value: 'vector', price: 0.08 } }, license: '有料のプランで所有' }

function setup(options: { replies: (MockReply | string)[]; keys?: Record<string, boolean>; budgetUsd?: number; fail?: string; costUsd?: number; generators?: GenModel[] }) {
  let n = 0
  const mock = createMockProvider({ respond: () => options.replies[Math.min(n++, options.replies.length - 1)], delayMs: 1 })
  const requests: GenRunRequest[] = []
  const files = new Map<string, string>()
  const mimeOf: Record<string, string> = { 'google-lyria': 'audio/mpeg', 'elevenlabs-music': 'audio/mpeg', tripo: 'model/gltf-binary', 'xai-video': 'video/mp4', recraft: 'image/svg+xml' }
  const gen: GenPlatform = {
    run: async (request) => {
      requests.push(request)
      if (options.fail) throw new Error(options.fail)
      const id = `media-${files.size + 1}`
      files.set(`${request.convId}/${id}`, `DATA-${request.service}`)
      const attachment: AttachmentRef = { id, name: request.name, kind: 'media', mime: mimeOf[request.service] ?? 'application/octet-stream', size: 10 }
      return { attachment, ...(options.costUsd !== undefined ? { costUsd: options.costUsd } : {}), ...(request.service === 'google-lyria' ? { text: '[Verse]' } : {}) }
    },
    modelViews: async (base64) => `data:image/jpeg;base64,views-of-${base64}`,
    videoFrames: async (base64) => `data:image/jpeg;base64,frames-of-${base64}`,
  }
  const images: ImagePlatform = {
    generate: async () => {
      throw new Error('not used')
    },
    store: async (_convId, name, base64) => ({ id: `img-file-${name}`, name, kind: 'image', mime: 'image/jpeg', size: base64.length }),
    thumbnail: async (base64, mime) => `data:image/jpeg;base64,thumb-of-${mime}-${base64}`,
  }
  const catalog = { ...BUNDLED_CATALOG, images: [recraft], generators: options.generators ?? [lyria, eleven, tripo, grokVideo] }
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      storage: memoryStorage({}),
      keyReadiness: async () => ({ locked: false, ready: options.keys ?? { google: true, tripo: true, xai: true, recraft: true } }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(catalog),
      images,
      gen,
      attachments: { load: async (convId, id) => files.get(`${convId}/${id}`) ?? Promise.reject(new Error('attachment_not_found')) },
    },
    () => undefined,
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
  return { core, mock, requests, files, c, start, toolResult, approve }
}

const call = (name: string, input: Record<string, unknown>, id = 'c1'): MockReply => ({ text: '', toolCalls: [{ id, name, input }] })

describe('カタログの、生成の道具のモデル', () => {
  it('同梱の一覧が読める（音楽・3D・動画。値段・使ってよい範囲が入っている）', () => {
    expect(new Set(BUNDLED_GEN_MODELS.map((m) => m.kind))).toEqual(new Set(['music', '3d', 'video']))
    for (const m of BUNDLED_GEN_MODELS) expect(m.license.length, m.id).toBeGreaterThan(10)
    expect(BUNDLED_GEN_MODELS.find((m) => m.id === 'grok-imagine-video-1.5')).toMatchObject({ per: 'second', price: 0.08 })
    // 画像の生成の道具の会社（Rust 側で作る）も、画像のモデルに入っている
    expect(BUNDLED_IMAGE_MODELS.filter((m) => m.api === 'gen').map((m) => m.service)).toEqual(['recraft', 'bfl', 'xai-image'])
  })

  it('知らない宛先・形の違うものは、読まない', () => {
    expect(() => parseGenModels([{ ...lyria, service: 'evil.example' }])).toThrow()
    expect(() => parseGenModels([{ ...lyria, kind: 'smell' }])).toThrow()
    expect(() => parseGenModels([{ ...lyria, id: '../v1/credits' }])).toThrow()
    expect(() => parseGenModels([{ ...eleven, seconds: undefined }])).toThrow()
    expect(() => parseGenModels([{ ...lyria, license: '' }])).toThrow()
  })

  it('長さと値段の目安：秒で数えるものは、長さ×単価。範囲の外は、範囲に収める', () => {
    expect(genSeconds(eleven, 500)).toBe(180)
    expect(genSeconds(eleven, undefined)).toBe(30)
    expect(genSeconds(lyria, 60)).toBeUndefined()
    expect(genPrice(eleven, 60)).toBeCloseTo(0.15)
    expect(genPrice(grokVideo, 15)).toBeCloseTo(1.2)
    expect(genPrice(lyria)).toBe(0.04)
  })
})

describe('音楽・3D・動画を作る（AI の道具 → 値段と使ってよい範囲を見せて、人の承認）', () => {
  it('曲：作る前に、モデル・長さ・値段・使ってよい範囲を見せる。許したら作って、会話に控えを入れる。料金は、予算に数える', async () => {
    const s = setup({ replies: [call(GEN_TOOL.music, { prompt: '明るいゲームの BGM、歌なし' }), '作りました。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: 'BGM を作って' })
    await until(() => (s.c().approvals?.length ?? 0) === 1, 'approval')
    const approval = s.c().approvals![0]
    expect(approval).toMatchObject({ tool: GEN_TOOL.music, group: 'music', priceUsd: 0.04 })
    expect(approval.input).toContain('Lyria 3 Clip')
    expect(approval.input).toContain('約30秒')
    expect(approval.input).toContain('SynthID')
    expect(s.requests).toHaveLength(0)
    s.core.handle({ type: 'tool_decide', convId, approvalId: approval.id, allow: true })
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.requests[0]).toMatchObject({ service: 'google-lyria', model: 'lyria-3-clip-preview', prompt: '明るいゲームの BGM、歌なし', name: 'snd1.mp3', convId })
    expect(s.requests[0].seconds).toBeUndefined()
    const item = s.c().images![0]
    expect(item).toMatchObject({ id: 'snd1', media: 'audio', seconds: 30, costUsd: 0.04, estimated: true, text: '[Verse]' })
    expect(item.thumb).toBeUndefined()
    expect(s.c().entries.at(-1)!.tools![0]).toMatchObject({ status: 'done', costUsd: 0.04, ref: { kind: 'image', id: 'snd1' } })
    expect(s.toolResult(1).content).toContain('snd1')
  })

  it('3D：4つの向きから描いた絵を、小さい写しにする。動画：秒数で値段が変わり、4つの時点の絵を写しにする', async () => {
    const s = setup({ replies: [call(GEN_TOOL['3d'], { prompt: '木の宝箱' }), 'はい。', call(GEN_TOOL.video, { prompt: '波', seconds: 10 }, 'c2'), 'はい。'], budgetUsd: 5 })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '宝箱の3Dモデル' })
    await s.approve(convId)
    await until(() => s.c().runs[0].status === 'completed', 'run 1')
    expect(s.c().images![0]).toMatchObject({ id: 'obj1', media: 'model', thumb: 'data:image/jpeg;base64,views-of-DATA-tripo', costUsd: 0.2 })
    s.core.handle({ type: 'send', convId, text: '波の動画' })
    await until(() => (s.c().approvals?.length ?? 0) === 1, 'approval 2')
    expect(s.c().approvals![0].priceUsd).toBeCloseTo(0.8)
    expect(s.c().approvals![0].input).toContain('10秒')
    s.core.handle({ type: 'tool_decide', convId, approvalId: s.c().approvals![0].id, allow: true })
    await until(() => s.c().runs[1]?.status === 'completed', 'run 2')
    expect(s.requests[1]).toMatchObject({ service: 'xai-video', seconds: 10, name: 'vid1.mp4' })
    expect(s.c().images![1]).toMatchObject({ id: 'vid1', media: 'video', seconds: 10, thumb: 'data:image/jpeg;base64,frames-of-DATA-xai-video' })
  })

  it('予算に収まらなければ、たずねずに断る（お金は、かからない）', async () => {
    const s = setup({ replies: [call(GEN_TOOL.video, { prompt: '長い動画', seconds: 15 }), '予算が足りません。'], budgetUsd: 0.5 })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '動画' })
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.c().approvals ?? []).toHaveLength(0)
    expect(s.requests).toHaveLength(0)
    expect(s.toolResult(1)).toMatchObject({ isError: true })
    expect(s.toolResult(1).content).toContain('予算')
  })

  it('キーが無い種類の道具は、AI に見せない。断られたら、そのまま伝えさせる', async () => {
    const s = setup({ replies: [call(GEN_TOOL.music, { prompt: '曲' }), 'すみません。'], keys: { tripo: true }, fail: 'gen_refused: HTTP 400: blocked by safety' })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '曲' })
    await until(() => s.c().runs[0].status === 'completed', 'run')
    const tools = s.mock.requests[0].tools?.map((t) => t.name) ?? []
    expect(tools).toContain(GEN_TOOL['3d'])
    expect(tools).not.toContain(GEN_TOOL.music)
    expect(tools).not.toContain(GEN_TOOL.video)
  })

  it('断られたときは、その理由を返す（料金は、かからない）', async () => {
    const s = setup({ replies: [call(GEN_TOOL['3d'], { prompt: '箱' }), 'すみません。'], fail: 'gen_refused: HTTP 400: content policy' })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '箱' })
    await s.approve(convId)
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.toolResult(1)).toMatchObject({ isError: true })
    expect(s.toolResult(1).content).toContain('断られました')
    expect(s.c().entries.at(-1)!.tools![0].costUsd).toBeUndefined()
  })

  it('画像の、生成の道具の会社（Recraft の SVG）：Rust 側が作って保存したものを読み、小さい写しを作る', async () => {
    const s = setup({ replies: [call(IMAGE_TOOL, { prompt: 'ロゴ' }), 'できました。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: 'ロゴを SVG で' })
    await until(() => (s.c().approvals?.length ?? 0) === 1, 'approval')
    expect(s.c().approvals![0].input).toContain('使ってよい範囲：有料のプランで所有')
    s.core.handle({ type: 'tool_decide', convId, approvalId: s.c().approvals![0].id, allow: true })
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.requests[0]).toMatchObject({ service: 'recraft', model: 'recraftv3_vector', shape: 'square', name: 'img1.png' })
    expect(s.c().images![0]).toMatchObject({ id: 'img1', file: { kind: 'media', mime: 'image/svg+xml' }, thumb: 'data:image/jpeg;base64,thumb-of-image/svg+xml-DATA-recraft', costUsd: 0.08 })
  })
})

describe('計画：音楽・3D・動画が要る作業', () => {
  const writer: Seat = { id: 'w', name: '素材係', providerId: 'google', modelId: 'gemini' }
  const coder: Seat = { id: 'c', name: '実装係', providerId: 'agent', modelId: 'codex' }

  it('needs の言い換えを、決まった形に直す', () => {
    expect(['BGM', '音楽', 'sound'].map(normalizeNeed)).toEqual(['music', 'music', 'music'])
    expect(['3D', 'glb', '3Dモデル'].map(normalizeNeed)).toEqual(['3d', '3d', '3d'])
    expect(['動画', 'movie'].map(normalizeNeed)).toEqual(['video', 'video'])
  })

  it('名刺：道具が使える種類だけ、機能に載る。持っていない作業者に割り振ると、足りないと分かる', () => {
    const card = seatCard(writer, { gen: { music: { model: 'Lyria 3 Clip', priceUsd: 0.04 }, '3d': { model: 'Tripo 3.1', priceUsd: 0.2 } } })
    expect(hasAbility(card, 'music')).toBe(true)
    expect(hasAbility(card, '3d')).toBe(true)
    expect(hasAbility(card, 'video')).toBe(false)
    const gaps = needGaps([{ id: 't1', seatId: 'c', needs: ['music'] }], [card, seatCard(coder)])
    expect(gaps[0]).toMatchObject({ missing: ['music'], nobody: [] })
  })

  it('計画の数と、置き場所：曲は assets/audio、3D は assets/models。計画に名前があれば、その名前（拡張子は中身に合わせる）', () => {
    const text = JSON.stringify({
      tasks: [{ id: 't1', seat: '素材係', instruction: 'BGM と宝箱', doneCriteria: ['a', 'b', 'c'], dependsOn: [], needs: ['music', '3d'], images: 0, music: 1, models3d: 9, videos: 2, imageFiles: ['game/bgm.wav'] }],
    })
    const parsed = parsePlan(text, [writer, coder])
    expect(parsed.ok).toBe(true)
    const task = parsed.ok ? parsed.plan.tasks[0] : undefined
    // needs に無い動画の数は、捨てる。多すぎる数は、上限に収める
    expect(task?.media).toEqual({ music: 1, '3d': 4 })
    expect(plannedMedia(task!, '3d')).toBe(4)
    expect(plannedMedia(task!, 'video')).toBe(0)
    expect(imagePlaces(task!, ['audio/mpeg', 'model/gltf-binary', 'video/mp4', 'image/svg+xml'])).toEqual(['game/bgm.mp3', 'assets/models/t1-2.glb', 'assets/video/t1-3.mp4', 'images/t1-4.svg'])
  })

  it('計画の承認の画面：作業ごとの、数と金額の見込み', () => {
    const card = seatCard(writer, { gen: { music: { model: 'Lyria 3 Clip', priceUsd: 0.04 }, '3d': { model: 'Tripo 3.1', priceUsd: 0.2 } } })
    const plan = { tasks: [{ id: 't1', seatId: 'w', instruction: 'x', doneCriteria: '- a', dependsOn: [], needs: ['music', '3d'], media: { music: 2 } }], cards: [card] }
    expect(mediaEstimates(plan)).toEqual([
      { taskId: 't1', need: 'music', count: 2, billing: 'approval', usd: 0.08 },
      { taskId: 't1', need: '3d', count: 1, billing: 'approval', usd: 0.2 },
    ])
  })

  it('会話の中の番号は、種類ごとに数える', () => {
    const base = { file: { id: 'f', name: 'x', kind: 'media' as const, mime: 'audio/mpeg', size: 1 }, prompt: '', model: '', runId: 'r', entryId: 'e', createdAt: 0 }
    expect(nextMediaId([{ ...base, id: 'snd2' }, { ...base, id: 'img7' }], 'music')).toBe('snd3')
    expect(nextMediaId([{ ...base, id: 'snd2' }], '3d')).toBe('obj1')
  })
})

describe('0.5.1：Tripo（画像から作る・面の数・テクスチャ・後処理）', () => {
  const p1 = BUNDLED_GEN_MODELS.find((m) => m.id === 'P1-20260311')!
  const h31 = BUNDLED_GEN_MODELS.find((m) => m.id === 'v3.1-20260211')!

  it('値段は、カタログ（extras.json）のクレジットの表で数える。P1 の面の数は、公式の 50〜20,000', () => {
    expect(p1.tripo).toMatchObject({ creditUsd: 0.01, faceLimit: { min: 50, max: 20000 } })
    expect(h31.tripo?.faceLimit).toBeUndefined()
    expect(tripoCredits(h31.tripo!, {})).toBe(20)
    expect(tripoCredits(h31.tripo!, { texture: 'none' })).toBe(10)
    expect(tripoCredits(h31.tripo!, { image: 'img1', texture: 'detailed' })).toBe(40)
    expect(tripoCredits(h31.tripo!, { views: { front: 'a', back: 'b' }, segment: true, retopology: true, rig: true, animations: ['preset:idle', 'preset:walk'] })).toBe(30 + 40 + 30 + 0 + 25 + 20)
    expect(tripoCredits(p1.tripo!, {})).toBe(40)
    // 0.5.2：P1 の公式の表（developers.tripo3d.com/en/pricing の P Series、2026-11-19）。色なし・標準の色・細かい色（HD +10）
    const p1Table = (choice: Parameters<typeof tripoCredits>[1]) => (['none', 'standard', 'detailed'] as const).map((texture) => tripoCredits(p1.tripo!, { ...choice, texture }))
    expect(p1Table({})).toEqual([30, 40, 50])
    expect(p1Table({ image: 'img1' })).toEqual([40, 50, 60])
    expect(p1Table({ views: { front: 'a', left: 'b' } })).toEqual([40, 50, 60])
    expect(() => parseGenModels([{ ...lyria, tripo: h31.tripo }])).toThrow()
    expect(() => parseGenModels([{ ...h31, tripo: { ...h31.tripo, text: [1] } }])).toThrow()
  })

  it('選び方を読む：範囲に収め、おかしなものは断る', () => {
    expect(readTripoChoice(p1, { faceLimit: 10, texture: 'detailed' }).choice).toEqual({ faceLimit: 50, texture: 'detailed' })
    expect(readTripoChoice(h31, { faceLimit: 1000 }).error).toBeTruthy()
    for (const bad of [{ texture: '8k' }, { views: { front: 'a' } }, { views: { back: 'a', left: 'b' } }, { image: 'a', views: { front: 'a', back: 'b' } }, { animations: ['preset:idle'] }, { rig: true, animations: ['idle'] }, { retopologyFaces: 100 }, { segment: 'yes' }]) {
      expect(readTripoChoice(p1, bad).error, JSON.stringify(bad)).toBeTruthy()
    }
    const lines = tripoPreview(p1, { image: 'img1', faceLimit: 3000, texture: 'standard', rig: true, animations: ['preset:idle'] })
    expect(lines.join('\n')).toContain('img1')
    expect(lines.at(-1)).toBe('料金の目安：85 クレジット（約 0.85 ドル）')
  })

  it('会話の画像から作る：承認の画面にクレジットとドルを出し、画像は添付の番号に直して Rust に渡す', async () => {
    const s = setup({
      generators: [p1],
      replies: [
        call(IMAGE_TOOL, { prompt: '宝箱の正面の絵' }),
        'できました。',
        call(GEN_TOOL['3d'], { prompt: '宝箱', image: 'img1', faceLimit: 2000, texture: 'standard', rig: true, animations: ['preset:idle'] }, 'c2'),
        'できました。',
      ],
      budgetUsd: 5,
    })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '宝箱の絵' })
    await s.approve(convId)
    await until(() => s.c().runs[0].status === 'completed', 'run 1')
    const tools = s.mock.requests[0].tools!.find((t) => t.name === GEN_TOOL['3d'])!
    expect(Object.keys((tools.inputSchema as { properties: Record<string, unknown> }).properties)).toEqual(
      expect.arrayContaining(['image', 'views', 'faceLimit', 'texture', 'segment', 'retopology', 'rig', 'animations']),
    )
    s.core.handle({ type: 'send', convId, text: 'この絵から3Dにして、立ち姿の動きも' })
    await until(() => (s.c().approvals?.length ?? 0) === 1, 'approval 2')
    const approval = s.c().approvals![0]
    expect(approval.priceUsd).toBeCloseTo(0.85)
    expect(approval.input).toContain('85 クレジット')
    expect(approval.input).toContain('画像（img1）から')
    s.core.handle({ type: 'tool_decide', convId, approvalId: approval.id, allow: true })
    await until(() => s.c().runs[1]?.status === 'completed', 'run 2')
    const imageFile = s.c().images!.find((i) => i.id === 'img1')!.file.id
    expect(s.requests[1]).toMatchObject({ service: 'tripo', model: 'P1-20260311', tripo: { image: imageFile, faceLimit: 2000, texture: 'standard', rig: true, animations: ['preset:idle'] } })
    expect(s.c().images!.find((i) => i.id === 'obj1')).toMatchObject({ costUsd: 0.85 })
  })

  it('0.5.3：P2 は、公式の表の値段。四角い面（FBX）と Smart UV は、使えるモデルでだけ選べる', () => {
    const p2 = BUNDLED_GEN_MODELS.find((m) => m.id === 'P2-20260801')!
    // 並びは v3.1（既定）→ P2 → P1（安いほう）
    const ids = BUNDLED_GEN_MODELS.filter((m) => m.service === 'tripo').map((m) => m.id)
    expect(ids.indexOf('v3.1-20260211')).toBeLessThan(ids.indexOf('P2-20260801'))
    expect(ids.indexOf('P2-20260801')).toBeLessThan(ids.indexOf('P1-20260311'))
    expect(p2.tripo).toMatchObject({ faceLimit: { min: 48, max: 50000 }, quadFaceLimit: { min: 48, max: 25000 }, quad: 5, smartUv: 20 })
    // developers.tripo3d.com/en/models/p2（2026-11-19）：文・画像・向き、どれも 100・110・120
    for (const source of [{}, { image: 'img1' }, { views: { front: 'a', back: 'b' } }]) {
      expect((['none', 'standard', 'detailed'] as const).map((texture) => tripoCredits(p2.tripo!, { ...source, texture }))).toEqual([100, 110, 120])
    }
    expect(tripoCredits(p2.tripo!, { quad: true })).toBe(115)
    expect(tripoCredits(p2.tripo!, { smartUv: true })).toBe(130)
    expect(tripoCredits(p1.tripo!, { smartUv: true })).toBe(60)
    // 四角い面は、面の数を 25,000 までに収める
    expect(readTripoChoice(p2, { quad: true, faceLimit: 40000 }).choice).toEqual({ quad: true, faceLimit: 25000 })
    expect(readTripoChoice(p2, { faceLimit: 40000 }).choice).toEqual({ faceLimit: 40000 })
    expect(readTripoChoice(p2, { quad: true, rig: true, animations: ['preset:idle'] }).error).toBeUndefined()
    // P1・H 系には、四角い面が無い。四角い面と Smart UV は、ほかの後処理と一緒にしない
    expect(readTripoChoice(p1, { quad: true }).error).toBeTruthy()
    expect(readTripoChoice(h31, { quad: true }).error).toBeTruthy()
    for (const bad of [{ quad: true, segment: true }, { quad: true, retopology: true }, { quad: true, smartUv: true }, { smartUv: true, rig: true }, { smartUv: true, segment: true }, { quad: 'yes' }]) {
      expect(readTripoChoice(p2, bad).error, JSON.stringify(bad)).toBeTruthy()
    }
    const lines = tripoPreview(p2, { quad: true, faceLimit: 8000 })
    expect(lines.join('\n')).toContain('四角い面')
    expect(lines.at(-1)).toBe('料金の目安：115 クレジット（約 1.15 ドル）')
  })

  it('0.5.3：四角い面で作ったものは、.fbx の名前で置く', async () => {
    const p2 = BUNDLED_GEN_MODELS.find((m) => m.id === 'P2-20260801')!
    const s = setup({ generators: [p2], replies: [call(GEN_TOOL['3d'], { prompt: '箱', quad: true }), 'できました。'], budgetUsd: 5 })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '四角い面の3D' })
    await s.approve(convId)
    await until(() => s.c().runs[0].status === 'completed', 'run')
    const tools = s.mock.requests[0].tools!.find((t) => t.name === GEN_TOOL['3d'])!
    expect(Object.keys((tools.inputSchema as { properties: Record<string, unknown> }).properties)).toEqual(expect.arrayContaining(['quad', 'smartUv']))
    expect(s.requests[0]).toMatchObject({ model: 'P2-20260801', tripo: { quad: true } })
    expect(s.requests[0].name).toMatch(/\.fbx$/)
  })

  it('会話に無い画像の番号は、作る前に断る（お金は、かからない）', async () => {
    const s = setup({ generators: [p1], replies: [call(GEN_TOOL['3d'], { prompt: '宝箱', image: 'img9' }), 'すみません。'] })
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '3D' })
    await until(() => s.c().runs[0].status === 'completed', 'run')
    expect(s.requests).toHaveLength(0)
    expect(s.toolResult(1)).toMatchObject({ isError: true })
    expect(s.toolResult(1).content).toContain('img9')
  })
})
