import { describe, expect, it } from 'vitest'
import { executePlan, planWithManager, type TaskState } from './manager'
import { createMockProvider, type MockReply } from './mock'
import type { Plan } from './plan'
import { DEFAULT_MODE } from './presets'
import { RunContext, type RunContextOptions, type TaskImage } from './runner'
import { idGen, seat, userEntry } from './testUtil'
import type { ToolHost } from './tools'
import type { AttachmentRef, ChatRequest, ModeConfig, Provider } from './types'

// マネージャーと部下が、互いを知る：要る機能（needs）の突き合わせと、成果物の画像を確認に渡すこと

const m = seat('m', 'マネージャー')
const w1 = seat('w1', '調査係')
const w2 = seat('w2', '画像係')
const seats = [m, w1, w2]
const cfg = (over: Partial<ModeConfig> = {}): ModeConfig => ({ ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm', ...over })
const ctxOf = (provider: Provider, over: Partial<RunContextOptions> = {}): RunContext =>
  new RunContext({ runId: 'r1', seats, transcript: [userEntry('ロゴを作って')], resolveProvider: () => provider, budgetUsd: 10, newId: idGen(), ...over })

const task = (id: string, seatName: string, needs: string[], extra: Record<string, unknown> = {}) => ({
  id,
  seat: seatName,
  instruction: `${id} の作業`,
  doneCriteria: ['条件1', '条件2', '条件3'],
  dependsOn: [],
  needs,
  ...extra,
})
const planOf = (...tasks: ReturnType<typeof task>[]) => JSON.stringify({ tasks })

// 画像係だけが、画像の道具を持つ
const seatTools: RunContextOptions['seatTools'] = (s) => (s.id === 'w2' ? { imageModel: 'gpt-image-1', imagePriceUsd: 0.04 } : {})

describe('計画：要る機能の突き合わせ', () => {
  it('機能を持たない作業者に割り振ったら、どの作業に何が足りないかを書いて、1回だけ出し直させる', async () => {
    const p = createMockProvider({ respond: (_r, i) => (i === 0 ? planOf(task('t1', '調査係', ['image'])) : planOf(task('t1', '画像係', ['image']))) })
    const r = await planWithManager(ctxOf(p, { seatTools }), cfg())
    expect(p.requests).toHaveLength(2)
    const cue = p.requests[1].messages[p.requests[1].messages.length - 1].content
    expect(cue).toContain('t1：担当の「調査係」は、image を持っていません。')
    expect(cue).toContain('image を持っている作業者に、割り振り直してください。')
    expect(r.ok && r.plan.tasks[0].seatId).toBe('w2')
    expect(r.ok && r.plan.cards?.find((c) => c.seatId === 'w2')?.abilities).toEqual(['image'])
  })

  it('出し直しても合わなければ、その計画のまま承認の画面に出す（画面が注意を出す）。チームの誰も持たない機能は、そう伝える', async () => {
    const p = createMockProvider({ respond: () => planOf(task('t1', '調査係', ['mcp:slack'])) })
    const r = await planWithManager(ctxOf(p, { seatTools }), cfg())
    expect(p.requests).toHaveLength(2)
    expect(p.requests[1].messages[p.requests[1].messages.length - 1].content).toContain('mcp:slack は、チームの誰も持っていません。')
    expect(r).toMatchObject({ ok: true, plan: { tasks: [{ id: 't1', seatId: 'w1', needs: ['mcp:slack'] }] } })
  })

  it('足りない機能が無ければ、出し直させない', async () => {
    const p = createMockProvider({ respond: () => planOf(task('t1', '画像係', ['image']), task('t2', '調査係', [])) })
    const r = await planWithManager(ctxOf(p, { seatTools }), cfg())
    expect(p.requests).toHaveLength(1)
    expect(r.ok).toBe(true)
  })

  it('計画の指示には、チームの決まり（同時に進める数・予算）が入る', async () => {
    const p = createMockProvider({ respond: () => planOf(task('t1', '画像係', [])) })
    await planWithManager(ctxOf(p, { seatTools, budgetUsd: 1 }), cfg({ parallel: true }))
    const sys = p.requests[0].messages[0].content
    expect(sys).toContain('チームの決まり')
    expect(sys).toContain('1.00 ドル')
    expect(sys).toContain('画像の生成（gpt-image-1。1枚ごとに人が承認）')
  })
})

describe('確認：成果物の画像を、画像として渡す', () => {
  const plan: Plan = {
    tasks: [{ id: 't1', seatId: 'w2', instruction: 'ロゴを作る', doneCriteria: '- 円の形\n- 青い色\n- 文字が入る', dependsOn: [], needs: ['image'] }],
  }
  const logo: AttachmentRef = { id: 'img-1', name: 'logo-review.jpg', kind: 'image', mime: 'image/jpeg', size: 10 }
  const images: TaskImage[] = [{ name: 'img-1（青い円のロゴ）', ref: logo, thumb: 'data:image/jpeg;base64,AAAA' }]
  const tools: ToolHost = {
    toolsFor: (s) => (s.id === 'w2' ? [{ name: 'make_image', title: '画像の生成', group: 'image', description: '画像を作る', inputSchema: { type: 'object', properties: {} } }] : []),
    run: async () => ({ content: '画像を作りました', ref: { kind: 'image' as const, id: 'img-1', name: 'logo.png' } }),
  }
  const sys = (req: ChatRequest): string => req.messages[0].content
  const isReview = (req: ChatRequest): boolean => sys(req).includes('"criteria"')
  const isReport = (req: ChatRequest): boolean => sys(req).includes('最終報告')

  const run = async (review: (req: ChatRequest) => string, over: Partial<RunContextOptions>) => {
    const p = createMockProvider({
      respond: (req): MockReply | string => {
        if (isReview(req)) return review(req)
        if (isReport(req)) return '最終報告です'
        if (req.messages.some((x) => x.role === 'tool')) return 'ロゴを作りました'
        return { text: '', toolCalls: [{ id: 'c1', name: 'make_image', input: {} }] }
      },
    })
    const requested: unknown[] = []
    const ctx = ctxOf(p, {
      tools,
      loadAttachment: async () => 'AAAA',
      taskImages: async (req) => {
        requested.push(req)
        return images
      },
      ...over,
    })
    const boards: TaskState[][] = []
    const r = await executePlan(ctx, { plan, config: cfg(), request: 'ロゴを作って', onBoard: (b) => boards.push(b) })
    return { ...r, p, requested }
  }
  const verdicts = (third: string, met = true) =>
    `{"criteria":[{"index":1,"met":true,"evidence":"画像は円"},{"index":2,"met":true,"evidence":"画像は青"},{"index":3,"met":${met},"evidence":"${third}"}],"issues":[],"summary":"ok"}`

  it('マネージャーが画像を読めるなら、画像を添えて、画像の中身を根拠に確かめさせる。作業カードに小さい写しが残る', async () => {
    const { board, p, requested } = await run(() => verdicts('画像に文字 LOGO がある'), { acceptsAttachment: () => true })
    expect(requested).toEqual([{ chat: ['img-1'] }])
    const rev = p.requests.find(isReview)!
    expect(rev.messages[1].attachments).toEqual([{ name: 'logo-review.jpg', kind: 'image', mime: 'image/jpeg', data: 'AAAA' }])
    expect(rev.messages[1].content).toContain('img-1（青い円のロゴ）')
    expect(board[0]).toMatchObject({ status: 'done', images })
  })

  it('マネージャーが画像を読めないなら、画像の条件は「人が確かめる」にさせる。それだけでは、不合格にしない', async () => {
    const { board, p } = await run(() => verdicts('人が確かめる：文字が入っているか', false), { acceptsAttachment: () => false })
    const rev = p.requests.find(isReview)!
    expect(rev.messages[1].attachments).toBeUndefined()
    expect(rev.messages[1].content).toContain('人が確かめる')
    expect(board[0].status).toBe('done')
    expect(board[0].verdicts?.[2]).toMatchObject({ met: true, human: true })
  })
})
