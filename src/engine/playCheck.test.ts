import { describe, expect, it } from 'vitest'
import { createFakeAgentRunner } from './agents'
import { canPlayCheck, executePlan } from './manager'
import { createMockProvider } from './mock'
import { parsePlan, PLAY_CHECK_MARK, type Plan } from './plan'
import { DEFAULT_MODE } from './presets'
import { emptyNote, humanEdit, mergeManagerNote, type WorkNote } from './notes'
import { noteInstruction, NOTE_ADD_RULE, NOTE_SCHEMA, PLAN_SCHEMA, planInstruction, playCheckReportNote } from './prompts'
import { RunContext, type PlayCheckStart, type TaskImageRequest } from './runner'
import { idGen, seat, userEntry } from './testUtil'
import type { ChatRequest, ChatResult, ModeConfig, Provider, Seat } from './types'

// 0.5.5「動かして確かめる」：確認の前に、作業用のコピーを動かし、確認する席に、ブラウザの道具（その URL だけ）を渡す。
// 本物のブラウザ・CLI・エージェントは使わない

const cliManager: Seat = { id: 'm', name: 'マネージャー', providerId: 'cli', modelId: 'claude:sonnet' }
const chatManager = seat('m', 'マネージャー')
const worker: Seat = { id: 'a', name: '実装係', providerId: 'agent', modelId: 'codex' }
const cfg = (): ModeConfig => ({ ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm', parallel: true, autoReview: false })
const PLAY = ['スコアが左上に出る', 'コンソールにエラーが無い']
const plan = (playChecks: string[] = PLAY): Plan => ({
  tasks: [{ id: 't1', seatId: 'a', instruction: 'スコアの表示を左上に移す', doneCriteria: '- テストが通る', dependsOn: [], ...(playChecks.length > 0 ? { playChecks } : {}) }],
})
const sys = (req: ChatRequest): string => req.messages[0].content
const user = (req: ChatRequest): string => String(req.messages[1]?.content ?? '')
const verdict = (met: boolean[]): string =>
  JSON.stringify({ criteria: met.map((x, i) => ({ index: i + 1, met: x, evidence: x ? '写し shot-2.png で確かめた' : 'shot-2.png で、スコアが右上に出ている' })), issues: [], summary: 'ok' })

/** 確認の返事を、回ごとに決める。動かして確かめた呼び出しには、画面の写しの名前を返す */
const provider = (reviews: string[], noteReply?: string): { api: Provider & { requests: ChatRequest[] } } => {
  let n = 0
  const base = createMockProvider({
    respond: (req) => {
      if (noteReply && sys(req).includes('「作業ノート」を')) return noteReply
      if (sys(req).includes('"criteria"')) return reviews[Math.min(n++, reviews.length - 1)]
      if (sys(req).includes('最終報告')) return '最終報告です'
      return '成果物\n\n## ノートに足すこと\nなし'
    },
  })
  const api = {
    ...base,
    requests: base.requests,
    async streamChat(req: ChatRequest): Promise<ChatResult> {
      const result = await base.streamChat(req)
      return req.playCheck ? { ...result, shots: [`req-${base.requests.length}/shot-1.png`, `req-${base.requests.length}/shot-2.png`] } : result
    },
  }
  return { api }
}

const run = async (options: { manager?: Seat; reviews: string[]; start?: PlayCheckStart; plan?: Plan }) => {
  const { api } = provider(options.reviews)
  const fake = createFakeAgentRunner({})
  const started: string[] = []
  const stopped: string[] = []
  const imageRequests: TaskImageRequest[] = []
  const ctx = new RunContext({
    runId: 'r1',
    seats: [options.manager ?? cliManager, worker],
    transcript: [userEntry('スコアを左上に移して')],
    resolveProvider: () => api,
    budgetUsd: 10,
    newId: idGen(),
    agents: fake,
    playCheck: {
      async start(taskKey) {
        started.push(taskKey)
        return options.start ?? { id: `check-${started.length}`, url: 'http://127.0.0.1:5173/', browser: 'Chrome DevTools' }
      },
      async stop(id) {
        stopped.push(id)
      },
    },
    taskImages: async (request) => {
      imageRequests.push(request)
      return (request.shots?.refs ?? []).map((ref) => ({ name: ref, ref: { id: ref, name: ref, kind: 'image' as const, mime: 'image/jpeg', size: 1 }, thumb: 'data:image/jpeg;base64,AA' }))
    },
  })
  const result = await executePlan(ctx, { plan: options.plan ?? plan(), config: cfg(), request: 'スコアを左上に移して' })
  return { ...result, api, fake, started, stopped, imageRequests }
}

describe('動かして確かめる（0.5.5）', () => {
  it('確認の前に動かし、確認の席に URL を渡す。画面で気づいたずれは差し戻し、直ったら通す。終わるたびに止める', async () => {
    const r = await run({ reviews: [verdict([true, false, true]), verdict([true, true, true])] })
    expect(r.outcome).toBe('completed')
    // 作業のたびに動かして、確認が終わるたびに止める
    expect(r.started).toHaveLength(2)
    expect(r.stopped).toEqual(['check-1', 'check-2'])
    const reviews = r.api.requests.filter((q) => sys(q).includes('"criteria"'))
    expect(reviews).toHaveLength(2)
    expect(reviews[0].playCheck).toBe('check-1')
    expect(user(reviews[0])).toContain('http://127.0.0.1:5173/')
    expect(user(reviews[0])).toContain(`${PLAY_CHECK_MARK}スコアが左上に出る`)
    expect(user(reviews[0])).toContain('完成の条件の 2〜3 番')
    // 画面の写しで気づいたずれは、作業者への差し戻しの理由に入る
    expect(r.fake.jobs).toHaveLength(2)
    expect(r.fake.jobs[1].prompt).toContain('スコアが右上に出ている')
    const state = r.board.find((s) => s.taskId === 't1')!
    expect(state.status).toBe('done')
    // 計画の完成の条件の判定と、動かして確かめることの判定は、分けて出す
    expect(state.verdicts).toHaveLength(1)
    expect(state.playCheck?.status).toBe('checked')
    expect(state.playCheck?.results?.map((v) => v.met)).toEqual([true, true])
    // 写しは、カードに出せる形にする（その回の確認のぶん）
    expect(state.playCheck?.shots?.length).toBe(2)
    expect(r.imageRequests.at(-1)?.shots?.runId).toBe('r1')
    // 最終報告にも、動かして確かめた結果を渡す（「ブラウザでの確認は未実施」と書かせない）
    const report = r.api.requests.find((q) => sys(q).includes('最終報告') && !sys(q).includes('"criteria"'))!
    expect(user(report)).toContain('# 動かして確かめた結果')
    expect(user(report)).toContain('1. ✓ スコアが左上に出る')
  })

  it('動かしたあと、答えが読めなかったら、計画の完成の条件だけで判定し直し、差し戻さない（動かして確かめたことは「確かめられなかった」）', async () => {
    const r = await run({ reviews: ['コードを読んで、パドルの操作方式を確認します。', verdict([true])] })
    expect(r.outcome).toBe('completed')
    expect(r.fake.jobs).toHaveLength(1)
    const reviews = r.api.requests.filter((q) => sys(q).includes('"criteria"'))
    expect(reviews).toHaveLength(2)
    expect(reviews[1].playCheck).toBeUndefined()
    const retryAsk = reviews[1].messages.map((m) => String(m.content)).join('\n')
    expect(retryAsk).toContain('ブラウザは、もう使えません')
    expect(user(reviews[1])).not.toContain(PLAY_CHECK_MARK)
    const state = r.board[0]
    expect(state.status).toBe('done')
    expect(state.playCheck).toMatchObject({ status: 'skipped', reason: 'check_no_answer' })
    // 撮った写しは、残す
    expect(state.playCheck?.shots?.length).toBe(2)
    expect(r.stopped).toEqual(['check-1'])
  })

  it('0.6.5：動かしたあとの返事が空でも、実行を失敗にせず、計画の完成の条件だけで判定し直す', async () => {
    const r = await run({ reviews: ['', verdict([true])] })
    expect(r.outcome).toBe('completed')
    const reviews = r.api.requests.filter((q) => sys(q).includes('"criteria"'))
    expect(reviews).toHaveLength(2)
    expect(reviews[1].playCheck).toBeUndefined()
    const asked = reviews[1].messages.map((m) => String(m.content)).join('\n')
    expect(asked).toContain('（答えを書かずに終わりました）')
    expect(r.board[0].status).toBe('done')
    expect(r.board[0].playCheck).toMatchObject({ status: 'skipped', reason: 'check_no_answer' })
  })

  it('別の会社のレビューも動かして確かめる。カードの写しは、あとの確認（マネージャーの判定）の写しを先に並べる', async () => {
    const reviewer: Seat = { id: 'x', name: 'Codex（レビュー）', providerId: 'cli', modelId: 'codex' }
    const { api } = provider([verdict([true, true, true])])
    const imageRequests: TaskImageRequest[] = []
    const ctx = new RunContext({
      runId: 'r1',
      // 作業者（Claude Code）と違う会社の席が、レビューする
      seats: [cliManager, { ...worker, modelId: 'claude' }, reviewer],
      transcript: [userEntry('x')],
      resolveProvider: () => api,
      budgetUsd: 10,
      newId: idGen(),
      agents: createFakeAgentRunner({}),
      playCheck: { start: async () => ({ id: 'check-1', url: 'http://127.0.0.1:5173/', browser: 'Chrome DevTools' }), stop: async () => undefined },
      taskImages: async (request) => {
        imageRequests.push(request)
        return []
      },
    })
    await executePlan(ctx, { plan: plan(), config: { ...cfg(), reviewerSeatId: 'x' }, request: 'x' })
    const played = api.requests.filter((q) => q.playCheck === 'check-1')
    expect(played).toHaveLength(2)
    expect(user(played[0])).toContain('確かめること：\n1. スコアが左上に出る')
    const refs = imageRequests.at(-1)!.shots!.refs
    expect(refs).toHaveLength(4)
    // 1つ目の呼び出し（レビュー）の写しより、2つ目（マネージャーの判定）の写しが先
    const [later, earlier] = [refs[0].split('/')[0], refs[3].split('/')[0]]
    expect(Number(later.slice(4))).toBeGreaterThan(Number(earlier.slice(4)))
  })

  it('確認する席がブラウザを使えない（チャットの席）ときは、動かさずに、いつもどおり確認する', async () => {
    const r = await run({ manager: chatManager, reviews: [verdict([true])] })
    expect(r.outcome).toBe('completed')
    expect(r.started).toHaveLength(0)
    const state = r.board.find((s) => s.taskId === 't1')!
    expect(state.playCheck).toMatchObject({ status: 'skipped', reason: 'check_seat' })
    const review = r.api.requests.find((q) => sys(q).includes('"criteria"'))!
    expect(review.playCheck).toBeUndefined()
    expect(user(review)).not.toContain(PLAY_CHECK_MARK)
  })

  it('動かせない・ブラウザの道具が無いときは、理由を出して、確認は止めない', async () => {
    const r = await run({ start: { error: 'check_no_browser' }, reviews: [verdict([true])] })
    expect(r.outcome).toBe('completed')
    expect(r.stopped).toHaveLength(0)
    expect(r.board[0].playCheck).toMatchObject({ status: 'skipped', reason: 'check_no_browser' })
    const engine = await run({ start: { error: 'play_unsupported: godot' }, reviews: [verdict([true])] })
    expect(engine.board[0].playCheck?.reason).toBe('play_unsupported: godot')
  })

  it('動かして確かめることが無い作業では、動かさない', async () => {
    const r = await run({ plan: plan([]), reviews: [verdict([true])] })
    expect(r.started).toHaveLength(0)
    expect(r.board[0].playCheck).toBeUndefined()
  })

  it('使えるのは、契約で動く Claude Code と Codex の席だけ', () => {
    expect(canPlayCheck(cliManager)).toBe(true)
    expect(canPlayCheck({ ...cliManager, modelId: 'codex' })).toBe(true)
    expect(canPlayCheck({ ...cliManager, modelId: 'cursor:auto' })).toBe(false)
    expect(canPlayCheck(chatManager)).toBe(false)
    expect(canPlayCheck(worker)).toBe(false)
  })

  it('計画で「動かして確かめること」を書かせ、読む（多すぎる・長すぎるものは捨てる）', () => {
    const text = planInstruction([{ name: '実装係' }])
    expect(text).toContain('playChecks')
    const schema = PLAN_SCHEMA.schema as { properties: { tasks: { items: { required: string[] } } } }
    expect(schema.properties.tasks.items.required).toContain('playChecks')
    const json = JSON.stringify({
      tasks: [{ id: 't1', seat: '実装係', instruction: 'x', doneCriteria: ['a', 'b', 'c'], dependsOn: [], playChecks: ['スペースで始まる', ' ', 'x'.repeat(201), '1', '2', '3', '4', '5', '6'] }],
    })
    const parsed = parsePlan(json, [{ id: 'a', name: '実装係' } as Seat])
    expect('plan' in parsed ? parsed.plan.tasks[0].playChecks : undefined).toEqual(['スペースで始まる', '1', '2', '3', '4', '5'])
  })
})

describe('人が書いた決めたことと、人の新しい依頼が食い違うとき（0.5.5）', () => {
  const before = (): WorkNote => humanEdit(emptyNote(), 'decisions', '- スコアは右上に右揃えで出す')

  it('マネージャーが「依頼ではっきり変わった」と書き写した人の行だけ外し、進み具合に「置き換えた」と残す', () => {
    const merged = mergeManagerNote(before(), { decisions: '- スコアは左上に出す\n- スコアは右上に右揃えで出す', progress: '- 実行1：左上に移した', artifacts: '' }, ['【人】- スコアは右上に右揃えで出す'])
    expect(merged.decisions).toBe('- スコアは左上に出す')
    expect(merged.human?.decisions).toEqual([])
    expect(merged.progress).toContain('人が決めた「スコアは右上に右揃えで出す」は、新しい依頼で置き換えた')
    // 次に書き直しても、もう足し戻さない
    expect(mergeManagerNote(merged, { decisions: '- スコアは左上に出す', progress: '', artifacts: '' }).decisions).toBe('- スコアは左上に出す')
  })

  it('書き写さなければ、人の行は、これまでどおり足し戻す（人の言い分が勝つ）', () => {
    const merged = mergeManagerNote(before(), { decisions: '- スコアは左上に出す', progress: '', artifacts: '' }, ['- 人が書いていない行'])
    expect(merged.decisions).toBe('- スコアは右上に右揃えで出す\n- スコアは左上に出す')
    expect(merged.progress).toBe('')
  })

  it('書き直しの指示と形に、置き換えの欄がある', () => {
    expect(noteInstruction(1200)).toContain('replaced')
    const schema = NOTE_SCHEMA.schema as { required: string[] }
    expect(schema.required).toContain('replaced')
  })

  it('人の依頼が無い実行（続きから動かした など）では、人の行を外さない', async () => {
    const { api } = provider([verdict([true])], JSON.stringify({ decisions: '- 左上', progress: '', artifacts: '', replaced: ['- スコアは右上に右揃えで出す'] }))
    const notes: WorkNote[] = []
    for (const request of ['', 'スコアを左上に']) {
      const ctx = new RunContext({ runId: 'r1', seats: [chatManager, worker], transcript: [userEntry('x')], resolveProvider: () => api, budgetUsd: 10, newId: idGen(), agents: createFakeAgentRunner({}) })
      await executePlan(ctx, { plan: plan([]), config: cfg(), request, note: before(), onNote: (n) => notes.push(n) })
    }
    expect(notes).toHaveLength(2)
    expect(notes[0].decisions).toContain('右上')
    expect(notes[1].decisions).not.toContain('右上')
  })
})

describe('最終報告に、動かして確かめた結果を渡す（0.5.5）', () => {
  it('確かめた作業は ✓✗ と根拠を、確かめられなかった作業は理由を書く', () => {
    const text = playCheckReportNote([
      { id: 't1', checks: ['左上に出る', 'エラーが無い'], status: 'checked', results: [{ met: true, evidence: 'shot-1.png' }, { met: false, evidence: '404' }], shots: 3 },
      { id: 't2', checks: ['動く'], status: 'skipped', reason: 'check_no_browser' },
    ])
    expect(text).toContain('# 動かして確かめた結果')
    expect(text).toContain('1. ✓ 左上に出る')
    expect(text).toContain('2. ✗ エラーが無い')
    expect(text).toContain('画面の写し 3 枚')
    expect(text).toContain('動かして確かめられなかった（check_no_browser）')
    expect(playCheckReportNote([])).toBe('')
  })
})

describe('ノートに細かい数を書かせない（0.5.5・ISSUES 225）', () => {
  it('決めたことには意図を書き、関係する決めたことも見直すよう、マネージャーと作業者に伝える', () => {
    const text = noteInstruction(1200)
    expect(text).toContain('座標')
    expect(text).toContain('関係する決めたことも見直し')
    expect(text).toContain('ライフ')
    expect(NOTE_ADD_RULE).toContain('細かい数は書きません')
  })
})
