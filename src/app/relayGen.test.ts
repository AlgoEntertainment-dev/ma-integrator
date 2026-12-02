import { describe, expect, it } from 'vitest'
import { BUNDLED_CATALOG } from '../catalog'
import { seatCard, type Plan } from '../engine'
import { browserEstimates, imageEstimates, mediaEstimates } from './managerView'
import { imageService, relayGen, relayImageModel } from './relayGen'

// 0.6.9（A・C）：作業者に渡すアプリの生成の道具の選び方と、承認の画面の見込み

const keys = (...ids: string[]) => (id: string) => ids.includes(id)

describe('0.6.9（A）：作業者に渡す生成の道具', () => {
  it('画像は、Google のキーがあれば Gemini の画像のモデルを優先する（選んだモデルが Google なら、それ）', () => {
    expect(relayImageModel(BUNDLED_CATALOG, {}, keys('google', 'openai'))?.id).toBe('gemini-nano-banana-2.1')
    expect(relayImageModel(BUNDLED_CATALOG, { imageModel: 'openai:gpt-image-2' }, keys('google', 'openai'))?.id).toBe('gemini-nano-banana-2.1')
    expect(relayImageModel(BUNDLED_CATALOG, { imageModel: 'google:gemini-3-pro-image' }, keys('google', 'openai'))?.id).toBe('gemini-3-pro-image')
    // Google のキーが無ければ、選んだモデルか、使える最初のもの
    expect(relayImageModel(BUNDLED_CATALOG, { imageModel: 'openai:gpt-image-2' }, keys('openai'))?.id).toBe('gpt-image-2')
    expect(relayImageModel(BUNDLED_CATALOG, {}, keys('openai'))?.providerId).toBe('openai')
    expect(relayImageModel(BUNDLED_CATALOG, {}, keys())).toBeUndefined()
  })

  it('Rust 側の宛先の名前に直す', () => {
    const google = relayImageModel(BUNDLED_CATALOG, {}, keys('google'))!
    const openai = relayImageModel(BUNDLED_CATALOG, {}, keys('openai'))!
    expect(imageService(google)).toBe('google-image')
    expect(imageService(openai)).toBe('openai-image')
  })

  it('キーのあるものだけを渡す。Tripo の1回の値段は、いちばん高い作り方（向きごと・テクスチャ付き）で見る', () => {
    expect(relayGen(BUNDLED_CATALOG, {}, keys())).toEqual({})
    const gen = relayGen(BUNDLED_CATALOG, {}, keys('google', 'tripo'))
    expect(Object.keys(gen).sort()).toEqual(['3d', 'image', 'music'])
    expect(gen.image?.spec).toMatchObject({ service: 'google-image', model: 'gemini-nano-banana-2.1', edit: true })
    // 0.6.10（E2）：1枚の見込みは、公式の1枚の値段（1K：0.0336 ドル）に、考えるぶん（2,000 × 文字の出力 7.5 ドル/100万）と読むぶん（3,000 × 入力 1.5 ドル/100万）を足したもの
    expect(gen.image?.priceUsd).toBeCloseTo(0.0336 + (2000 * 7.5 + 3000 * 1.5) / 1_000_000)
    expect(relayGen(BUNDLED_CATALOG, {}, keys('openai')).image?.priceUsd).toBeLessThan(0.05)
    expect(gen['3d']?.spec.service).toBe('tripo')
    expect(gen['3d']?.spec.tripo?.multiview).toBeDefined()
    expect(gen['3d']!.priceUsd!).toBeGreaterThanOrEqual(0.2)
  })
})

describe('0.6.9：承認の画面の見込み', () => {
  const agent = { id: 'a', name: '実装係', providerId: 'agent', modelId: 'claude' }
  const codex = { id: 'b', name: '実装係2', providerId: 'agent', modelId: 'codex' }
  const chat = { id: 'c', name: '調べ係', providerId: 'google', modelId: 'gemini-3-pro' }
  const gen = relayGen(BUNDLED_CATALOG, {}, keys('google', 'tripo'))
  const cards = [seatCard(agent, { access: { network: false, mcp: [], gen } }), seatCard(codex, { access: { network: false, mcp: [], gen } }), seatCard(chat, { browser: true })]
  const task = (id: string, seatId: string, extra: Partial<Plan['tasks'][number]>) => ({ id, seatId, instruction: 'x', doneCriteria: 'y', dependsOn: [], ...extra })

  it('エージェントがアプリのキーで作るものは、キーの額として出る。Codex は、計画が言わなければ契約の中', () => {
    const plan: Plan = {
      tasks: [task('t1', 'a', { needs: ['files', 'image', '3d'], images: 4, media: { '3d': 1 } }), task('t2', 'b', { needs: ['files', 'image'], images: 2 }), task('t3', 'b', { needs: ['files', 'image'], images: 2, imageTool: 'app' })],
      cards,
    }
    const images = imageEstimates(plan)
    expect(images.find((e) => e.taskId === 't1')).toMatchObject({ count: 4, billing: 'key' })
    expect(images.find((e) => e.taskId === 't1')?.usd).toBeCloseTo(4 * gen.image!.priceUsd!)
    expect(images.find((e) => e.taskId === 't2')).toMatchObject({ billing: 'subscription' })
    expect(images.find((e) => e.taskId === 't3')).toMatchObject({ billing: 'key' })
    expect(mediaEstimates(plan)).toEqual([{ taskId: 't1', need: '3d', count: 1, billing: 'key', usd: gen['3d']!.priceUsd }])
  })

  it('チャットの席の内蔵ブラウザは、needs に browser がある作業だけ、写しのトークンの見込みを出す', () => {
    const plan: Plan = { tasks: [task('t1', 'c', { needs: ['browser:web'], sites: ['example.com'] }), task('t2', 'c', { needs: [] })], cards }
    expect(browserEstimates(plan)).toEqual([{ taskId: 't1', maxCalls: 30, tokens: 240_000 }])
    // 0.6.13（B3）：席の入力の単価が分かれば、ドルでも
    const priced = { ...plan, cards: plan.cards!.map((c) => (c.kind === 'chat' ? { ...c, inputPriceUsd: 0.0000005 } : c)) }
    expect(browserEstimates(priced)[0].usd).toBeCloseTo(0.12)
    expect(browserEstimates({ ...plan, cards: [seatCard(chat, {})] })).toEqual([])
  })
})
