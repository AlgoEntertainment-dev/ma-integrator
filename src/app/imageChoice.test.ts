import { describe, expect, it } from 'vitest'
import { BUNDLED_CATALOG } from '../catalog'
import { pickImageModels, prompts, requestedImageVendor, seatCard, taskAccess, type ImageChoice, type Plan, type SeatCard } from '../engine'
import { agentsMeantAsReviewers, browserAgentsFor, imageEstimates } from './managerView'
import { imageChoices } from './relayGen'

// 0.6.13（B・C）：作業ごとの画像のモデル（ISSUES 325）と、内蔵ブラウザの作業を契約のエージェントへ

const keys = (...ids: string[]) => (id: string) => ids.includes(id)

describe('0.6.13（C）：作業ごとの画像のモデル', () => {
  it('依頼の文が指す会社を読む', () => {
    expect(requestedImageVendor('Gemini で 4 つの向きの絵を作って')).toBe('google')
    expect(requestedImageVendor('nano banana で')).toBe('google')
    expect(requestedImageVendor('GPT Image で描いて')).toBe('openai')
    expect(requestedImageVendor('FLUX で')).toBe('bfl')
    expect(requestedImageVendor('宝箱の 3D を作って')).toBeUndefined()
  })

  it('選べるモデルは、キーのあるものだけ。Google を勧める順で先に。エージェントに渡せる宛先つき', () => {
    const list = imageChoices(BUNDLED_CATALOG, {}, keys('google', 'openai'))
    expect(list[0]).toMatchObject({ key: 'google:gemini-nano-banana-2.1', vendor: 'google', spec: { service: 'google-image' } })
    expect(list.every((c) => c.vendor === 'google' || c.vendor === 'openai')).toBe(true)
    expect(list.find((c) => c.vendor === 'openai')?.priceUsd).toBeGreaterThan(0)
    expect(imageChoices(BUNDLED_CATALOG, {}, keys())).toEqual([])
  })

  const choices: ImageChoice[] = [
    { key: 'google:gemini-nano-banana-2.1', label: 'Nano Banana 2.1', vendor: 'google', priceUsd: 0.07, spec: { service: 'google-image', model: 'gemini-nano-banana-2.1', label: 'Nano Banana 2.1' } },
    { key: 'openai:gpt-image-1-mini', label: 'GPT Image 1 mini', vendor: 'openai', priceUsd: 0.01, spec: { service: 'openai-image', model: 'gpt-image-1-mini', label: 'GPT Image 1 mini' } },
  ]
  const plan = (imageModel?: string): Plan => ({
    tasks: [
      { id: 't1', seatId: 'g', instruction: '絵', doneCriteria: '- 4 枚', dependsOn: [], needs: ['image'], images: 4, ...(imageModel ? { imageModel } : {}) },
      { id: 't2', seatId: 'g', instruction: '文', doneCriteria: '- ある', dependsOn: [] },
    ],
  })

  it('計画に書いたモデルを使う。無い名前は消す。設定が空で、依頼が会社を指していれば、その会社のモデル', () => {
    expect(pickImageModels(plan('openai:gpt-image-1-mini'), { choices, chosen: false }, 'Gemini で').tasks[0].imageModel).toBe('openai:gpt-image-1-mini')
    expect(pickImageModels(plan('google:nope'), { choices, chosen: true }, '').tasks[0].imageModel).toBeUndefined()
    const asked = pickImageModels(plan(), { choices, chosen: false }, 'Gemini で絵を作って')
    expect(asked.tasks[0].imageModel).toBe('google:gemini-nano-banana-2.1')
    expect(asked.imageAsked).toEqual({ vendor: 'google', missing: false })
    expect(asked.imageChoices).toEqual(choices)
    // 画像の要らない作業には、付けない
    expect(asked.tasks[1].imageModel).toBeUndefined()
    // 設定で選んであれば、依頼の文からは変えない（今までどおり）
    expect(pickImageModels(plan(), { choices, chosen: true }, 'Gemini で').tasks[0].imageModel).toBeUndefined()
    // 指していなければ、今までどおり
    expect(pickImageModels(plan(), { choices, chosen: false }, '宝箱').tasks[0].imageModel).toBeUndefined()
  })

  it('依頼が指す会社のキーが無ければ、黙って変えずに、承認の画面で知らせる', () => {
    const p = pickImageModels(plan(), { choices: [choices[1]], chosen: false }, 'Gemini で絵を')
    expect(p.tasks[0].imageModel).toBeUndefined()
    expect(p.imageAsked).toEqual({ vendor: 'google', missing: true })
  })

  it('エージェントの中継の画像の道具は、作業のモデルにする（承認の画面の額も）', () => {
    const codex = seatCard({ id: 'c', name: 'Codex', providerId: 'agent', modelId: 'codex' }, {
      access: { network: true, mcp: [], browser: true, gen: { image: { model: 'GPT Image 1 mini', priceUsd: 0.01, spec: choices[1].spec! } } },
    })
    const task = { ...plan('google:gemini-nano-banana-2.1').tasks[0], seatId: 'c', imageTool: 'app' as const }
    const gen = taskAccess(task, codex, choices).gen!
    expect(gen.tools[0]).toMatchObject({ service: 'google-image', model: 'gemini-nano-banana-2.1', maxCount: 4, unitUsd: 0.07 })
    expect(gen.capUsd).toBeCloseTo(0.28)
    // 決めていなければ、今までどおり（名刺の画像のモデル）
    expect(taskAccess({ ...task, imageModel: undefined }, codex, choices).gen!.tools[0].model).toBe('gpt-image-1-mini')
    const est = imageEstimates({ tasks: [task], cards: [codex], imageChoices: choices })
    expect(est).toEqual([{ taskId: 't1', count: 4, billing: 'key', usd: expect.closeTo(0.28, 5), model: 'Nano Banana 2.1' }])
  })

  it('Codex（自前の画像は OpenAI）に「Gemini で」と頼んだら、アプリのキーの道具（imageTool "app"）で作らせる', () => {
    const codex = seatCard({ id: 'g', name: 'Codex', providerId: 'agent', modelId: 'codex' }, {
      access: { network: true, mcp: [], gen: { image: { model: 'GPT Image 1 mini', priceUsd: 0.01, spec: choices[1].spec! } } },
    })
    const picked = pickImageModels(plan(), { choices, chosen: false }, 'Gemini で絵を', [codex])
    expect(picked.tasks[0]).toMatchObject({ imageModel: 'google:gemini-nano-banana-2.1', imageTool: 'app' })
    // 指していなければ、自前のまま
    expect(pickImageModels(plan(), { choices, chosen: false }, '絵を', [codex]).tasks[0].imageTool).toBeUndefined()
  })

  it('計画の指示に、選べるモデルの名前を載せる', () => {
    const text = prompts.planInstruction([seatCard({ id: 'g', name: 'Gemini', providerId: 'google', modelId: 'gemini-x' }, { imageModel: 'Nano Banana 2.1' })], [], undefined, { imageChoices: choices })
    expect(text).toContain('imageModel')
    expect(text).toContain('google:gemini-nano-banana-2.1（Nano Banana 2.1・1枚 約 0.070 ドル）')
  })
})

describe('0.6.13（B）：内蔵ブラウザの作業は、契約のエージェントを先に', () => {
  const codex: SeatCard = seatCard({ id: 'c', name: 'Codex', providerId: 'agent', modelId: 'codex' }, { access: { network: true, mcp: [], browser: true } })
  const gemini: SeatCard = seatCard({ id: 'g', name: 'Gemini', providerId: 'google', modelId: 'gemini-x' }, { browser: true, inputPriceUsd: 0.0000005 })

  it('両方がいれば、計画の指示に「エージェントを先に」を載せる。片方だけなら載せない', () => {
    expect(prompts.planInstruction([codex, gemini])).toContain('API キーのチャットの作業者（画面を読むたびに、トークンの料金がかかる）に任せるのは、そういうエージェントがいないときだけ')
    expect(prompts.planInstruction([gemini])).not.toContain('そういうエージェントがいないときだけ')
    expect(prompts.planInstruction([codex])).not.toContain('そういうエージェントがいないときだけ')
  })

  it('API キーの席に任せた外のサイトの作業には、承認の画面で、任せられるエージェントの名前を出す', () => {
    const task = { id: 't2', seatId: 'g', instruction: 'Tripo', doneCriteria: '- glb', dependsOn: [], needs: ['browser:web'], sites: ['tripo3d.ai'] }
    expect(browserAgentsFor(task, { tasks: [task], cards: [codex, gemini] })).toEqual(['Codex'])
    expect(browserAgentsFor({ ...task, seatId: 'c' }, { tasks: [task], cards: [codex, gemini] })).toEqual([])
    expect(browserAgentsFor(task, { tasks: [task], cards: [gemini] })).toEqual([])
  })
})

describe('0.6.13（D・ISSUES 324）：確認のつもりで置いたエージェント', () => {
  it('名前か役割が「確認・レビュー」のエージェントに、作業が入ったら、承認の画面で知らせる', () => {
    const seats = [
      { id: 'm', name: 'マネージャー', providerId: 'google', modelId: 'g' },
      { id: 'c', name: '確認係', providerId: 'agent', modelId: 'codex' },
      { id: 'w', name: '作業係', providerId: 'agent', modelId: 'claude', role: '実装' },
    ]
    const task = (seatId: string) => ({ id: seatId, seatId, instruction: 'x', doneCriteria: '- x', dependsOn: [] })
    expect(agentsMeantAsReviewers(seats, [task('c'), task('w')])).toEqual(['確認係'])
    expect(agentsMeantAsReviewers(seats, [task('w')])).toEqual([])
  })
})
