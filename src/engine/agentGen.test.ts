import { describe, expect, it } from 'vitest'
import { createFakeAgentRunner, type AgentRunner } from './agents'
import { combineHosts } from './checkTools'
import { executePlan } from './manager'
import { createMockProvider, type MockReply } from './mock'
import type { Plan } from './plan'
import { parsePlan } from './plan'
import { DEFAULT_MODE } from './presets'
import { agentAccessNote, genToolsNote, PLAN_SCHEMA } from './prompts'
import { RunContext } from './runner'
import { agentImageVia, cardText, seatCard, taskAccess, taskGen, type AppGen } from './team'
import { idGen, seat, userEntry } from './testUtil'
import type { ChatRequest, ModeConfig, Seat } from './types'
import type { ToolHost } from './tools'

// 0.6.9（A・B・C）：アプリの生成の道具を、中継で作業者に渡す。承認した数と額までで、費用は予算に数える

const appGen: AppGen = {
  image: { model: 'Nano Banana 2.1', priceUsd: 0.045, spec: { service: 'google-image', model: 'gemini-nano-banana-2.1', label: 'Nano Banana 2.1', sizes: { square: '1024x1024' }, edit: true } },
  '3d': { model: 'Tripo 3.1', priceUsd: 0.4, spec: { service: 'tripo', model: 'v3.1-20260211', label: 'Tripo 3.1' } },
}
const claude: Seat = { id: 'a', name: '実装係', providerId: 'agent', modelId: 'claude' }
const codex: Seat = { id: 'b', name: '実装係2', providerId: 'agent', modelId: 'codex' }
const withGen = { access: { network: false, mcp: [], gen: appGen } }

describe('0.6.9（A）：名刺と、作業ごとの生成の許可', () => {
  it('自前の画像の道具が無いエージェントは、アプリのキーで画像と 3D を作れる（名刺に、モデルと1枚の値段が出る）', () => {
    const card = seatCard(claude, withGen)
    expect(card.abilities).toEqual(expect.arrayContaining(['files', 'image', '3d']))
    expect(card.image).toMatchObject({ via: 'relay', billing: 'key', model: 'Nano Banana 2.1', priceUsd: 0.045 })
    expect(cardText(card)).toContain('Nano Banana 2.1')
    expect(seatCard(claude, { access: { network: false, mcp: [] } }).abilities).not.toContain('image')
  })

  it('承認した数と、数×単価の額だけを渡す。作らない種類・外した種類は渡さない', () => {
    const card = seatCard(claude, withGen)
    const gen = taskGen({ needs: ['files', 'image', '3d'], images: 4, media: { '3d': 1 } }, card)!
    expect(gen.tools.map((t) => [t.kind, t.maxCount, t.unitUsd])).toEqual([
      ['image', 4, 0.045],
      ['3d', 1, 0.4],
    ])
    expect(gen.capUsd).toBeCloseTo(0.58)
    expect(gen.tools[0]).toMatchObject({ service: 'google-image', model: 'gemini-nano-banana-2.1', edit: true })
    expect(taskGen({ needs: ['files', 'image', '3d'], images: 4, revoked: ['3d'] }, card)!.tools.map((t) => t.kind)).toEqual(['image'])
    expect(taskGen({ needs: ['files'] }, card)).toBeUndefined()
    expect(taskAccess({ needs: ['files', 'image'], images: 20 }, card).gen?.tools[0].maxCount).toBe(8)
    // チャットの席には渡さない（チャットの席は、1回ごとに人が承認する道具を使う）
    expect(taskGen({ needs: ['image'] }, seatCard(seat('c'), { imageModel: 'x' }))).toBeUndefined()
  })

  it('Codex は、計画が何も言わなければ自前の画像の道具（契約の中）。imageTool が "app" のときだけアプリのキーを使う', () => {
    const card = seatCard(codex, withGen)
    expect(card.image?.via).toBe('agent')
    expect(agentImageVia({ needs: ['image'] }, card)).toBe('own')
    expect(agentImageVia({ needs: ['image'], imageTool: 'app' }, card)).toBe('app')
    expect(taskGen({ needs: ['image'], images: 2 }, card)).toBeUndefined()
    expect(taskGen({ needs: ['image'], images: 2, imageTool: 'app' }, card)?.tools[0].maxCount).toBe(2)
    expect(agentImageVia({ needs: ['image'] }, seatCard(claude, withGen))).toBe('app')
    expect(agentImageVia({ needs: ['files'] }, card)).toBeUndefined()
  })

  it('計画の imageTool は、画像を作る作業でだけ読む。計画の形にも入っている', () => {
    const read = (task: Record<string, unknown>) => {
      const out = parsePlan(JSON.stringify({ tasks: [{ id: 't1', seat: '実装係2', instruction: 'x', doneCriteria: ['a がある', 'b がある', 'c がある'], dependsOn: [], ...task }] }), [codex])
      if (!out.ok) throw new Error(JSON.stringify(out.error))
      return out.plan.tasks[0]
    }
    expect(read({ needs: ['files', 'image'], images: 2, imageTool: 'app' }).imageTool).toBe('app')
    expect(read({ needs: ['files'], imageTool: 'app' }).imageTool).toBeUndefined()
    expect(read({ needs: ['files', 'image'], images: 2, imageTool: '' }).imageTool).toBeUndefined()
    const schema = JSON.stringify(PLAN_SCHEMA)
    expect(schema).toContain('"imageTool"')
  })

  it('作業者への指示には、数と額と、正面→向きごと→3D の流れが書いてある', () => {
    const gen = taskGen({ needs: ['image', '3d'], images: 4, media: { '3d': 1 } }, seatCard(claude, withGen))!
    const note = genToolsNote(gen)
    expect(note).toContain('4枚まで')
    expect(note).toContain('0.58 ドル')
    expect(note).toContain('assets/')
    expect(note).toContain('views')
    expect(genToolsNote({ tools: [gen.tools[0]], capUsd: 0.18 })).not.toContain('views に渡し')
  })

  it('0.6.10：生成の道具があるとき、「MCP は使えない」とだけは書かない（アプリの道具 maic は使えると書く）', () => {
    const gen = taskGen({ needs: ['image'], images: 2 }, seatCard(claude, withGen))!
    const note = agentAccessNote({ network: false, mcp: [], gen })
    expect(note).not.toContain('- MCP：この作業では、使えません。')
    expect(note).toContain('ほかの MCP（外のサービス）：この作業では、使えません。上に書いた、アプリの道具（中継の MCP「maic」）は使えます。')
    expect(agentAccessNote({ network: false, mcp: [], browser: 'local' })).toContain('アプリの道具（中継の MCP「maic」）は使えます')
    expect(agentAccessNote({ network: false, mcp: [] })).toContain('- MCP：この作業では、使えません。')
  })
})

describe('0.6.9（C）：ふだんの道具と内蔵ブラウザの道具を合わせる', () => {
  const host = (names: string[], label: string): ToolHost & { calls: string[] } => {
    const calls: string[] = []
    return {
      calls,
      toolsFor: () => names.map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} }, group: 'x' }) as never),
      run: async (_seat, call) => {
        calls.push(`${label}:${call.name}`)
        return { content: 'ok' } as never
      },
    }
  }

  it('名前で振り分ける。同じ名前は、ブラウザのほうを使う。片方だけなら、そのまま', async () => {
    const base = host(['web_search', 'shared'], 'base')
    const browser = host(['app_browser__open', 'shared'], 'browser')
    const both = combineHosts(base, browser)!
    const s = seat('c')
    expect(both.toolsFor(s).map((t) => t.name)).toEqual(['web_search', 'app_browser__open', 'shared'])
    await both.run(s, { id: '1', name: 'app_browser__open', arguments: {} } as never, {} as never)
    await both.run(s, { id: '2', name: 'web_search', arguments: {} } as never, {} as never)
    await both.run(s, { id: '3', name: 'shared', arguments: {} } as never, {} as never)
    expect([...base.calls, ...browser.calls]).toEqual(['base:web_search', 'browser:app_browser__open', 'browser:shared'])
    expect(combineHosts(base, undefined)).toBe(base)
    expect(combineHosts(undefined, browser)).toBe(browser)
  })
})

describe('0.6.9（A）：実行の中の、生成の額', () => {
  const m = seat('m', 'マネージャー')
  const PASS = '{"criteria":[{"index":1,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
  const sys = (req: ChatRequest): string => req.messages[0].content
  const api = (review: (n: number) => string) => {
    let reviews = 0
    return createMockProvider({
      delayMs: 1,
      respond: (req): MockReply | string => {
        if (sys(req).includes('"criteria"')) return review(++reviews)
        if (sys(req).includes('最終報告')) return '最終報告です'
        return { text: 'x', costUsd: 0.001 }
      },
    })
  }
  const cfg: ModeConfig = { ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm' }
  const plan: Plan = { tasks: [{ id: 't1', seatId: 'a', instruction: '絵と 3D を作る', doneCriteria: '3D がある', dependsOn: [], needs: ['files', 'image', '3d'], images: 4, media: { '3d': 1 } }] }

  /** 偽のエージェントに、Rust が返す生成の記録（前の回を含めた合計）を足す */
  const runner = (totals: { count: number; costUsd: number; files: string[] }[]) => {
    const inner = createFakeAgentRunner({ respond: () => ({ costUsd: 0.03 }) })
    let n = 0
    const wrapped: AgentRunner = {
      run: async (job, onLine) => {
        const result = await inner.run(job, onLine)
        const t = totals[Math.min(n++, totals.length - 1)]
        return { ...result, access: { network: false, mcp: ['app-gen'], calls: [], refused: 0, gen: [{ kind: 'image', model: 'gemini-nano-banana-2.1', count: t.count, errors: 0, refused: 0, costUsd: t.costUsd, estimated: false, files: t.files }] } }
      },
      stop: (id) => inner.stop(id),
    }
    return { inner, wrapped }
  }

  const start = (agents: AgentRunner, review: (n: number) => string, budgetUsd = 10, requested: unknown[] = []) => {
    const provider = api(review)
    const ctx = new RunContext({
      runId: 'r1',
      seats: [m, claude],
      transcript: [userEntry('宝箱の 3D を作って')],
      resolveProvider: () => provider,
      budgetUsd,
      newId: idGen(),
      agents,
      seatTools: (s) => (s.id === 'a' ? withGen : {}),
      taskImages: async (request) => {
        requested.push(request)
        return []
      },
    })
    return { ctx, done: executePlan(ctx, { plan, config: cfg, request: '宝箱の 3D を作って' }) }
  }

  it('承認した数と額を渡し、作った額を、その作業の費用と予算に入れる', async () => {
    const { inner, wrapped } = runner([{ count: 2, costUsd: 0.09, files: ['assets/front.png', 'assets/back.png'] }])
    const { ctx, done } = start(wrapped, () => PASS)
    expect((await done).outcome).toBe('completed')
    const access = inner.jobs[0].access as { gen?: { tools: { kind: string; maxCount: number }[]; capUsd: number } }
    expect(access.gen?.tools.map((t) => [t.kind, t.maxCount])).toEqual([
      ['image', 4],
      ['3d', 1],
    ])
    expect(access.gen?.capUsd).toBeCloseTo(0.58)
    expect(inner.jobs[0].prompt).toContain('アプリのキーで作れるもの')
    const entry = ctx.transcript.find((e) => e.kind === 'task')!
    expect(entry.costUsd).toBeCloseTo(0.12)
    expect(entry.agentGen).toEqual([{ kind: 'image', count: 2, costUsd: 0.09, files: ['assets/front.png', 'assets/back.png'] }])
  })

  it('差し戻しの続きでは、前の回に作った数と額を引いて渡す。費用は、増えたぶんだけ数える', async () => {
    const { inner, wrapped } = runner([
      { count: 3, costUsd: 0.135, files: ['assets/a.png', 'assets/b.png', 'assets/c.png'] },
      { count: 4, costUsd: 0.18, files: ['assets/a.png', 'assets/b.png', 'assets/c.png', 'assets/d.png'] },
    ])
    const { ctx, done } = start(wrapped, (n) => (n === 1 ? '{"pass": false, "reason": "後ろの絵が無い"}' : PASS))
    expect((await done).outcome).toBe('completed')
    expect(inner.jobs).toHaveLength(2)
    const second = inner.jobs[1].access as { gen?: { tools: { kind: string; maxCount: number }[]; capUsd: number } }
    expect(second.gen?.tools.map((t) => [t.kind, t.maxCount])).toEqual([
      ['image', 1],
      ['3d', 1],
    ])
    expect(second.gen?.capUsd).toBeCloseTo(0.58 - 0.135)
    const entries = ctx.transcript.filter((e) => e.kind === 'task')
    expect(entries[1].agentGen).toEqual([{ kind: 'image', count: 1, costUsd: expect.closeTo(0.045, 5), files: ['assets/d.png'] }])
    expect(entries.reduce((sum, e) => sum + (e.costUsd ?? 0), 0)).toBeCloseTo(0.03 + 0.18) // 続きの呼び出しは、セッションの合計の費用を知らせる（偽物は 0.03 のまま）
  })

  it('0.6.9（B）：作った画像と 3D モデル（差分に入らないものも）を、確認に絵として渡すよう頼む', async () => {
    const { wrapped } = runner([{ count: 2, costUsd: 0.49, files: ['assets/front.png', 'assets/chest.glb'] }])
    const requested: unknown[] = []
    const { done } = start(wrapped, () => PASS, 10, requested)
    expect((await done).outcome).toBe('completed')
    expect(requested).toEqual([{ agent: { runId: 'r1', taskKey: 't1', files: ['assets/front.png', 'assets/chest.glb'] } }])
  })

  it('承認した額が予算の残りより大きければ、作業を始めない（アプリのキーの画像と同じ決まり）', async () => {
    const { inner, wrapped } = runner([{ count: 0, costUsd: 0, files: [] }])
    const { done } = start(wrapped, () => PASS, 0.2)
    const result = await done
    expect(inner.jobs).toHaveLength(0)
    expect(result.board[0]).toMatchObject({ status: 'aborted', abortReason: 'budget_exceeded' })
  })
})
