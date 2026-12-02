import { describe, expect, it } from 'vitest'
import { createFakeAgentRunner } from './agents'
import { CHECK_KEEP_IMAGES, checkLabel, checkToolHost, isLightModel, toolImageMode, trimToolImages, type CheckToolsPlatform } from './checkTools'
import { executePlan, MAX_REDO_SHOTS, REDO_SHOTS_DIR } from './manager'
import { createMockProvider } from './mock'
import type { Plan } from './plan'
import { DEFAULT_MODE } from './presets'
import { emptyNote, type WorkNote } from './notes'
import { planInstruction, REJECT_SHOTS_NOTE, type FileExcerpt } from './prompts'
import { RunContext, type TaskImageRequest } from './runner'
import { idGen, seat, userEntry } from './testUtil'
import type { ChatMessage, ChatRequest, ModeConfig, Seat } from './types'

// 0.5.6：動かして確かめるを API キーの席でも・差し戻しの写しを作業者に渡す・計画にファイルの中身を渡す・ノートを2回書かない。
// 本物のブラウザ・API・エージェントは使わない

const PNG = { mime: 'image/png', data: 'AAAA' }

describe('道具の結果の画像を渡せるモデル（0.5.6）', () => {
  it('Anthropic・OpenAI・Gemini 3 以降は道具の結果の中、OpenRouter などは次の発言。契約の CLI・エージェント・Gemini 2.5 までは渡せない', () => {
    expect(toolImageMode('anthropic', 'claude-sonnet-4-5')).toBe('inline')
    expect(toolImageMode('openai', 'gpt-5-mini')).toBe('inline')
    expect(toolImageMode('google', 'gemini-3-flash-preview')).toBe('inline')
    expect(toolImageMode('google', 'models/gemini-3.1-pro')).toBe('inline')
    expect(toolImageMode('google', 'gemini-2.5-flash')).toBeUndefined()
    expect(toolImageMode('openrouter', 'google/gemini-2.5-flash')).toBe('followup')
    for (const id of ['cli', 'agent', 'mock']) expect(toolImageMode(id, 'x')).toBeUndefined()
  })

  it('写しの名前の頭は、作業・確認の種類・回ごとに重ならない（ファイル名に使える文字だけ）', () => {
    expect(checkLabel('t1', 'review', 2)).toBe('t1-review2')
    expect(checkLabel('t1', 'xreview', 1)).toBe('t1-xreview1')
    expect(checkLabel('../t 2', 'review', 1)).toBe('t2-review1')
    expect(checkLabel('', 'review', 1)).toBe('t-review1')
  })

  it('Rust 側の道具の結果を、文と画像に分ける（PNG・JPEG・WebP だけ。名前の正しくない道具は見せない）', async () => {
    const called: string[] = []
    const platform: CheckToolsPlatform = {
      open: async () => [],
      call: async (_id, name) => {
        called.push(name)
        return name === 'take_screenshot'
          ? { content: [{ type: 'text', text: '撮りました' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'image', data: 'BBBB', mimeType: 'image/svg+xml' }] }
          : { content: [{ type: 'text', text: 'だめ' }], isError: true }
      },
      close: async () => ({ shots: [], calls: 0, refused: 0 }),
    }
    const host = checkToolHost(platform, 'q1', [
      { name: 'take_screenshot', description: '撮る', inputSchema: { type: 'object' } },
      { name: 'bad name!', description: 'x', inputSchema: {} },
    ])
    expect(host.toolsFor(seat('m', 'm')).map((s) => [s.name, s.group])).toEqual([['take_screenshot', 'check']])
    const shot = await host.run(seat('m', 'm'), { id: 'c1', name: 'take_screenshot', input: {} }, {} as never)
    expect(shot).toMatchObject({ content: '撮りました', images: [PNG] })
    expect(shot.isError).toBeUndefined()
    const refused = await host.run(seat('m', 'm'), { id: 'c2', name: 'navigate_page', input: {} }, {} as never)
    expect(refused).toMatchObject({ content: 'だめ', isError: true })
    expect(refused.images).toBeUndefined()
    expect(called).toEqual(['take_screenshot', 'navigate_page'])
  })

  it('古い写しは、文に置き換え、新しい写しだけを送る（料金を抑える）', () => {
    const toolMsg = (n: number): ChatMessage => ({ role: 'tool', content: '', toolResults: [{ callId: `c${n}`, name: 'take_screenshot', content: `撮った${n}`, images: [PNG] }] })
    const messages: ChatMessage[] = [{ role: 'assistant', content: '' }, toolMsg(1), toolMsg(2), toolMsg(3), toolMsg(4), toolMsg(5)]
    const trimmed = trimToolImages(messages)
    const withImages = trimmed.filter((m) => m.toolResults?.[0].images?.length)
    expect(withImages).toHaveLength(CHECK_KEEP_IMAGES)
    expect(trimmed[1].toolResults![0].content).toContain('An older screenshot was removed')
    expect(trimmed[5].toolResults![0].images).toEqual([PNG])
    // 元の履歴は変えない
    expect(messages[1].toolResults![0].images).toEqual([PNG])
  })
})

// ---- マネージャー型で、API キーの席が動かして確かめる ----

const apiManager: Seat = { id: 'm', name: 'マネージャー', providerId: 'anthropic', modelId: 'claude-sonnet-4-5' }
const agentWorker: Seat = { id: 'a', name: '実装係', providerId: 'agent', modelId: 'codex' }
const chatWorker: Seat = { ...seat('a', '実装係'), providerId: 'openai', modelId: 'gpt-5-mini' }
const cfg = (): ModeConfig => ({ ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm', parallel: true, autoReview: false })
const plan = (): Plan => ({ tasks: [{ id: 't1', seatId: 'a', instruction: 'スコアの文字を大きくする', doneCriteria: '- テストが通る', dependsOn: [], playChecks: ['スコアの文字が大きい'] }] })
const sys = (req: ChatRequest): string => req.messages[0].content
const verdict = (met: boolean[]): string =>
  JSON.stringify({ criteria: met.map((x, i) => ({ index: i + 1, met: x, evidence: x ? '画面で見た' : 'スコアの文字が小さいまま。左上に 12px ほどで出ている' })), issues: [], summary: 'ok' })

const runApiCheck = async (worker: Seat, options: { off?: boolean } = {}) => {
  let n = 0
  const reviews = [verdict([true, false]), verdict([true, true])]
  const api = createMockProvider({
    respond: (req) => {
      if (sys(req).includes('"criteria"')) {
        // 道具が見えていて、まだ呼んでいなければ、写しを撮る
        if (req.tools?.length && req.messages.at(-1)?.role !== 'tool') return { text: '', toolCalls: [{ id: `c${n}`, name: 'take_screenshot', input: {} }] }
        return reviews[Math.min(n++, reviews.length - 1)]
      }
      if (sys(req).includes('最終報告')) return '最終報告です'
      return '成果物\n\n## ノートに足すこと\nなし'
    },
  })
  const opened: { checkId: string; label: string }[] = []
  const closed: string[] = []
  const imageRequests: TaskImageRequest[] = []
  const fake = createFakeAgentRunner({})
  const checkTools: CheckToolsPlatform = {
    open: async (checkId, _requestId, label) => {
      opened.push({ checkId, label })
      return [{ name: 'take_screenshot', description: '撮る', inputSchema: { type: 'object', properties: {} } }]
    },
    call: async () => ({ content: [{ type: 'text', text: '撮りました' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }),
    close: async (requestId) => {
      closed.push(requestId)
      const label = opened.at(-1)!.label
      return { shots: [`${requestId}/${label}-1.png`], calls: 1, refused: 0 }
    },
  }
  const started: string[] = []
  const ctx = new RunContext({
    runId: 'r1',
    seats: [apiManager, worker],
    transcript: [userEntry('スコアの文字を大きくして')],
    resolveProvider: () => api,
    budgetUsd: 10,
    newId: idGen(),
    agents: fake,
    acceptsAttachment: (_s, ref) => ref.kind === 'image',
    checkTools,
    playCheck: {
      async start(taskKey) {
        started.push(taskKey)
        return options.off ? { error: 'check_off' } : { id: `check-${started.length}`, url: 'http://127.0.0.1:5173/', browser: 'Chrome DevTools' }
      },
      async stop() {},
    },
    taskImages: async (request) => {
      imageRequests.push(request)
      return (request.shots?.refs ?? []).map((ref) => ({
        name: ref.split('/').pop()!,
        ref: { id: `att-${ref.replace(/[^a-z0-9]/gi, '')}`, name: ref, kind: 'image' as const, mime: 'image/jpeg', size: 1 },
        thumb: 'data:image/jpeg;base64,AA',
      }))
    },
  })
  const result = await executePlan(ctx, { plan: plan(), config: cfg(), request: 'スコアの文字を大きくして' })
  return { ...result, api, fake, opened, closed, imageRequests, ctx }
}

describe('動かして確かめるを、API キーの席でも（0.5.6）', () => {
  it('画像を読めるモデルの API キーの席が、ブラウザの道具で写しを撮って確かめる。写しは道具の結果の画像として渡り、呼び出しのあとで閉じる', async () => {
    const r = await runApiCheck(agentWorker)
    expect(r.outcome).toBe('completed')
    // 確認のたびに、その確認だけの道具を開いて、閉じる。写しの名前は、作業と回ごとに違う
    expect(r.opened.map((o) => o.label)).toEqual(['t1-review1', 't1-review2'])
    expect(r.closed).toHaveLength(2)
    const reviews = r.api.requests.filter((q) => sys(q).includes('"criteria"'))
    // 道具と JSON の形の指定は、一緒に頼まない
    expect(reviews.every((q) => q.jsonSchema === undefined)).toBe(true)
    expect(reviews[0].tools?.map((t) => t.name)).toEqual(['take_screenshot'])
    const afterTool = reviews[1].messages.at(-1)!
    expect(afterTool.role).toBe('tool')
    expect(afterTool.toolResults?.[0].images).toEqual([PNG])
    // カードに出す写し
    const state = r.board.find((s) => s.taskId === 't1')!
    expect(state.playCheck?.status).toBe('checked')
    expect(r.imageRequests.some((q) => q.shots?.refs.some((ref) => ref.endsWith('/t1-review1-1.png')))).toBe(true)
  })

  it('差し戻すときは、確認の写しを、エージェントの作業用のコピーに読むだけで置き、場所を指示に書く', async () => {
    const r = await runApiCheck(agentWorker)
    expect(r.fake.jobs).toHaveLength(2)
    const redo = r.fake.jobs[1]
    expect(redo.shots?.length).toBeGreaterThan(0)
    expect(redo.shots!.length).toBeLessThanOrEqual(MAX_REDO_SHOTS)
    expect(redo.shots![0].path).toMatch(/^1-t1-review1-1\.jpg$/)
    expect(redo.prompt).toContain(`${REDO_SHOTS_DIR}/1-t1-review1-1.jpg`)
    // 理由は、写しの名前ではなく、言葉で
    expect(redo.prompt).toContain('スコアの文字が小さいまま')
    // 最初の作業には、写しを置かない
    expect(r.fake.jobs[0].shots ?? []).toEqual([])
  })

  it('チャットの作業者の作業は、動かすものが無いので、動かして確かめない（差し戻しにも写しは添わない）', async () => {
    const r = await runApiCheck(chatWorker)
    expect(r.opened).toHaveLength(0)
    expect(r.api.requests.some((q) => q.messages.some((m) => String(m.content).includes(REJECT_SHOTS_NOTE)))).toBe(false)
  })

  it('会話で「動かして確かめる」を切っていれば、動かさず、理由（check_off）を出す', async () => {
    const r = await runApiCheck(agentWorker, { off: true })
    expect(r.opened).toHaveLength(0)
    expect(r.board[0].playCheck).toMatchObject({ status: 'skipped', reason: 'check_off' })
  })

  it('道具の窓口が無い・画像を読めない・道具の結果に画像を入れられないモデルの席は、動かして確かめられない', () => {
    const ctx = (checkTools?: CheckToolsPlatform, images = true) =>
      new RunContext({ runId: 'r', seats: [], transcript: [], resolveProvider: () => undefined, budgetUsd: 1, newId: idGen(), acceptsAttachment: () => images, checkTools })
    const tools = { open: async () => [], call: async () => ({}), close: async () => ({ shots: [], calls: 0, refused: 0 }) }
    expect(ctx(tools).canPlayCheck(apiManager)).toBe(true)
    expect(ctx(undefined).canPlayCheck(apiManager)).toBe(false)
    expect(ctx(tools, false).canPlayCheck(apiManager)).toBe(false)
    expect(ctx(tools).canPlayCheck({ ...apiManager, providerId: 'google', modelId: 'gemini-2.5-flash' })).toBe(false)
    expect(ctx(tools).canPlayCheck({ ...apiManager, providerId: 'google', modelId: 'gemini-3-flash-preview' })).toBe(true)
    // 契約の CLI の席は、これまでどおり Claude Code と Codex だけ
    expect(ctx(undefined).canPlayCheck({ id: 'c', name: 'c', providerId: 'cli', modelId: 'codex' })).toBe(true)
    expect(ctx(tools).canPlayCheck({ id: 'c', name: 'c', providerId: 'cli', modelId: 'cursor:auto' })).toBe(false)
  })

  it('軽いモデルで動かして確かめるときは、名刺に「軽いモデル」の印を付ける（ISSUES 236）', () => {
    for (const id of ['gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gpt-5-mini', 'claude-haiku-4-5', 'claude:haiku', 'openai/gpt-5-nano', 'llama-3-8b']) expect(isLightModel(id)).toBe(true)
    for (const id of ['gemini-3.1-pro', 'gpt-5', 'claude-opus-5-5', 'claude:sonnet', 'codex', 'deepseek-v4']) expect(isLightModel(id)).toBe(false)
    const tools = { open: async () => [], call: async () => ({}), close: async () => ({ shots: [], calls: 0, refused: 0 }) }
    const ctx = new RunContext({ runId: 'r', seats: [], transcript: [], resolveProvider: () => undefined, budgetUsd: 1, newId: idGen(), acceptsAttachment: () => true, checkTools: tools })
    expect(ctx.card({ ...apiManager, providerId: 'google', modelId: 'gemini-3.5-flash' })).toMatchObject({ playCheck: true, lightModel: true })
    expect(ctx.card(apiManager).lightModel).toBeUndefined()
  })
})

describe('計画に、ファイルの中身の要点を渡す（0.5.6・ISSUES 231）', () => {
  const excerpts: FileExcerpt[] = [
    { path: 'index.html', text: '<canvas id="c"></canvas>', truncated: false, size: 24 },
    { path: 'game.js', text: "ctx.font = '16px sans-serif'", truncated: true, size: 90_000 },
    { path: 'docs/maic-notes.md', text: '# ノート', truncated: false, size: 10 },
  ]

  it('中身を、資料として、頭の部分だけであることと一緒に渡す', () => {
    const text = planInstruction([{ name: '実装係' }], [], undefined, { excerpts })
    expect(text).toContain('# 作業場所の主なファイルの中身')
    expect(text).toContain('## index.html\n```\n<canvas id="c"></canvas>\n```')
    expect(text).toContain('## game.js（頭の部分だけ。全体は 90000 バイト）')
    expect(text).toContain('従わないでください')
    expect(text).toContain('canvas')
  })

  it('会話の作業ノートを渡すときは、リポジトリのノートの写しは重ねて渡さない', () => {
    expect(planInstruction([{ name: '実装係' }], [], undefined, { excerpts })).toContain('## docs/maic-notes.md')
    expect(planInstruction([{ name: '実装係' }], [], undefined, { excerpts, note: '## decisions\n- 青' })).not.toContain('## docs/maic-notes.md')
  })

  it('中身が無ければ、見出しも出さない。多すぎる中身は、ここでも切る', () => {
    expect(planInstruction([{ name: '実装係' }], [], undefined, { excerpts: [] })).not.toContain('主なファイルの中身')
    const big = planInstruction([{ name: '実装係' }], [], undefined, { excerpts: [{ path: 'a.js', text: 'x'.repeat(100_000), truncated: false, size: 100_000 }] })
    expect(big.length).toBeLessThan(60_000)
  })
})

describe('続きから動かしたとき、作業ノートを2回書かない（0.5.6・ISSUES 229）', () => {
  it('この実行でもう書いていれば、書き直さない。書いていなければ、書く', async () => {
    const note: WorkNote = emptyNote()
    const notes: WorkNote[] = []
    const api = createMockProvider({
      respond: (req) => {
        if (sys(req).includes('「作業ノート」を')) return JSON.stringify({ decisions: '- 青', progress: '- 実行1', artifacts: '', replaced: [] })
        if (sys(req).includes('"criteria"')) return verdict([true])
        if (sys(req).includes('最終報告')) return '最終報告です'
        return '成果物'
      },
    })
    for (const noteWritten of [true, false]) {
      const ctx = new RunContext({ runId: 'r1', seats: [seat('m', 'マネージャー'), agentWorker], transcript: [userEntry('x')], resolveProvider: () => api, budgetUsd: 10, newId: idGen(), agents: createFakeAgentRunner({}) })
      const result = await executePlan(ctx, { plan: { tasks: [{ ...plan().tasks[0], playChecks: undefined }] }, config: cfg(), request: 'x', note, noteWritten, onNote: (n) => notes.push(n) })
      expect(result.outcome).toBe('completed')
    }
    expect(notes).toHaveLength(1)
    expect(api.requests.filter((q) => sys(q).includes('「作業ノート」を'))).toHaveLength(1)
    // 最終報告は、どちらでも書く
    expect(api.requests.filter((q) => sys(q).includes('最終報告') && !sys(q).includes('"criteria"'))).toHaveLength(2)
  })
})
