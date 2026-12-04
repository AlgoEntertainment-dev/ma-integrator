import { describe, expect, it } from 'vitest'
import { buildMessages } from './history'
import {
  canTransitionTask,
  unfinishedTasks,
  missingFromReport,
  countManagerCalls,
  decideUnverified,
  executePlan,
  hasUnverified,
  managerSetup,
  planWithManager,
  type TaskState,
} from './manager'
import { createMockProvider, type MockReply } from './mock'
import { criteriaOf, extractJson, formatCriteria, parsePlan, parseReview, rejectionText, topoOrder, validatePlan, type Plan } from './plan'
import { buildSteps, countCalls, DEFAULT_MODE, resolveMode, UNLIMITED } from './presets'
import { RunContext, type RunContextOptions } from './runner'
import { idGen, seat, seatEntry, userEntry } from './testUtil'
import type { ChatRequest, ModeConfig, Provider } from './types'

const m = seat('m', 'マネージャー', '全体の品質に責任を持ってください。')
const w1 = seat('w1', '調査係', '事実を調べてください。')
const w2 = seat('w2', '執筆係')
const seats = [m, w1, w2]

const cfg = (over: Partial<ModeConfig> = {}): ModeConfig => ({
  ...DEFAULT_MODE,
  roles: 'manager',
  managerSeatId: 'm',
  ...over,
})

const ctxOf = (provider: Provider, over: Partial<RunContextOptions> = {}): RunContext =>
  new RunContext({
    runId: 'r1',
    seats,
    transcript: [userEntry('新製品の紹介記事を作って')],
    resolveProvider: () => provider,
    budgetUsd: 10,
    newId: idGen(),
    ...over,
  })

const planJson = JSON.stringify({
  tasks: [
    { id: 't1', seat: '調査係', instruction: '製品の特徴を3つ調べる', doneCriteria: ['特徴が3つある', '特徴が3つある（その2）', '特徴が3つある（その3）'], dependsOn: [] },
    { id: 't2', seat: '執筆係', instruction: '見出し案を5つ作る', doneCriteria: ['見出しが5つある', '見出しが5つある（その2）', '見出しが5つある（その3）'], dependsOn: [] },
    {
      id: 't3',
      seat: '執筆係',
      instruction: '特徴と見出しを使って記事を書く',
      doneCriteria: ['400字以上', '400字以上（その2）', '400字以上（その3）'],
      dependsOn: ['t1', 't2'],
    },
  ],
})

const plan: Plan = {
  tasks: [
    { id: 't1', seatId: 'w1', instruction: '製品の特徴を3つ調べる', doneCriteria: '- 特徴が3つある\n- 特徴が3つある（その2）\n- 特徴が3つある（その3）', dependsOn: [] },
    { id: 't2', seatId: 'w2', instruction: '見出し案を5つ作る', doneCriteria: '- 見出しが5つある\n- 見出しが5つある（その2）\n- 見出しが5つある（その3）', dependsOn: [] },
    {
      id: 't3',
      seatId: 'w2',
      instruction: '特徴と見出しを使って記事を書く',
      doneCriteria: '- 400字以上\n- 400字以上（その2）\n- 400字以上（その3）',
      dependsOn: ['t1', 't2'],
    },
  ],
}

const PASS = '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"},{"index":4,"met":true,"evidence":"ok"},{"index":5,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
const sys = (req: ChatRequest): string => req.messages[0].content
const isReview = (req: ChatRequest): boolean => sys(req).includes('"criteria"')
const isReport = (req: ChatRequest): boolean => sys(req).includes('最終報告')
const isWork = (req: ChatRequest): boolean => sys(req).includes('あなたは作業者')
const taskIdOf = (req: ChatRequest): string => /# タスク (\S+)/.exec(req.messages[1].content)?.[1] ?? ''
const instructionOf = (req: ChatRequest): string => /# 指示書\n(.+)/.exec(req.messages[1].content)?.[1] ?? ''
const kindOf = (req: ChatRequest): string => (isReview(req) ? 'review' : isReport(req) ? 'report' : 'work')

/** 作業・確認・報告に、それぞれ決まった返事をするモック */
const worker = (review: (req: ChatRequest, n: number) => MockReply | string = () => PASS) => {
  let reviews = 0
  return createMockProvider({
    delayMs: 1,
    respond: (req) => {
      if (isReview(req)) return review(req, ++reviews)
      if (isReport(req)) return '最終報告です'
      const rework = req.messages.filter((x) => x.role === 'user').length - 1
      return `成果物(${instructionOf(req)})${rework > 0 ? `・修正${rework}` : ''}`
    },
  })
}

describe('計画の読み取り', () => {
  it('コードブロックや前後の文章に包まれたJSONも読む', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(extractJson('計画は次のとおりです。\n{"a":1}\n以上です。')).toEqual({ a: 1 })
    expect(() => extractJson('JSONではない')).toThrow()
  })

  it('seat の表示名を席に対応づけて、計画として読む', () => {
    expect(parsePlan(planJson, [w1, w2])).toEqual({ ok: true, plan })
  })

  it('読めない計画は、理由つきで不合格にする', () => {
    const bad = (tasks: unknown) => parsePlan(JSON.stringify({ tasks }), [w1, w2])
    const t = { id: 't1', seat: '調査係', instruction: 'x', doneCriteria: ['y1', 'y2', 'y3'], dependsOn: [] as string[] }
    expect(parsePlan('こんにちは', [w1])).toMatchObject({ ok: false, error: { code: 'not_json' } })
    expect(parsePlan('{"foo":1}', [w1])).toMatchObject({ ok: false, error: { code: 'bad_shape' } })
    expect(bad([])).toMatchObject({ ok: false, error: { code: 'no_tasks' } })
    expect(bad([{ ...t, seat: '知らない人' }])).toMatchObject({ ok: false, error: { code: 'unknown_seat' } })
    expect(bad([t, t])).toMatchObject({ ok: false, error: { code: 'duplicate_id' } })
    expect(bad([{ ...t, instruction: ' ' }])).toMatchObject({ ok: false, error: { code: 'empty_field' } })
    expect(bad([{ ...t, dependsOn: ['t9'] }])).toMatchObject({ ok: false, error: { code: 'unknown_dependency' } })
    expect(
      bad([
        { ...t, dependsOn: ['t2'] },
        { ...t, id: 't2', dependsOn: ['t1'] },
      ]),
    ).toMatchObject({ ok: false, error: { code: 'cycle' } })
  })

  it('編集後の計画も同じ検査にかけられる。先行タスクが先に来る順に並べられる', () => {
    expect(validatePlan(plan, ['w1', 'w2'])).toBeNull()
    expect(validatePlan(plan, ['w1'])).toMatchObject({ code: 'unknown_seat' })
    const reversed: Plan = { tasks: [...plan.tasks].reverse() }
    expect(topoOrder(reversed)!.map((t) => t.id).indexOf('t3')).toBe(2)
  })

  it('確認結果を読む。読めなければ null（合格とはみなさない）', () => {
    // 前の形（合否だけ）：不合格は、そのまま受け取る。合格は、条件ごとの判定が無いので、認めない
    expect(parseReview('{"pass": false, "reason": "見出しが3つしかない"}')).toEqual({
      pass: false,
      reason: '見出しが3つしかない',
    })
    expect(parseReview('```json\n{"pass": true, "reason": "ok"}\n```')).toBeNull()
    expect(parseReview('たぶん大丈夫です')).toBeNull()
    expect(parseReview('{"pass": "yes"}')).toBeNull()
    expect(parseReview('[1, 2]')).toBeNull()
  })

  const verdict = (criteria: unknown[], issues: unknown[] = [], summary = 'まとめ'): string => JSON.stringify({ criteria, issues, summary })
  const met = (index: number, evidence = '成果物の3行目'): unknown => ({ index, met: true, evidence })

  it('合否は、アプリが決める：条件が全部満たされていれば合格。1つでも満たしていなければ、不合格', () => {
    expect(parseReview(verdict([met(1), met(2), met(3)]), 3)).toEqual({
      pass: true,
      reason: 'まとめ',
      criteria: [
        { met: true, evidence: '成果物の3行目' },
        { met: true, evidence: '成果物の3行目' },
        { met: true, evidence: '成果物の3行目' },
      ],
      issues: [],
    })
    const one = parseReview(verdict([met(1), { index: 2, met: false, evidence: '見出しが3つしかない' }, met(3)]), 3)!
    expect(one.pass).toBe(false)
    expect(one.criteria!.map((c) => c.met)).toEqual([true, false, true])
    // マネージャーが「合格」と書いてきても、条件ごとの判定が優先
    expect(parseReview(JSON.stringify({ pass: true, criteria: [met(1), { index: 2, met: false, evidence: 'x' }], issues: [], summary: '' }), 2)!.pass).toBe(false)
  })

  it('確かめられないものは、満たしていない扱い：判定が無い条件、根拠の無い「満たしている」、met が true でないもの', () => {
    // 3つの条件のうち、2つしか判定していない
    expect(parseReview(verdict([met(1), met(2)]), 3)).toMatchObject({ pass: false, criteria: [{ met: true }, { met: true }, { met: false, evidence: '' }] })
    // 根拠が、空
    expect(parseReview(verdict([met(1), { index: 2, met: true, evidence: '  ' }]), 2)).toMatchObject({ pass: false, criteria: [{ met: true }, { met: false }] })
    // met が、文字
    expect(parseReview(verdict([{ index: 1, met: 'true', evidence: 'x' }]), 1)!.pass).toBe(false)
    // 番号が無ければ、並びの順に読む。同じ番号が2つあれば、最初のもの
    expect(parseReview(verdict([{ met: true, evidence: 'a' }, { met: true, evidence: 'b' }]), 2)!.pass).toBe(true)
    expect(parseReview(verdict([{ index: 1, met: false, evidence: 'だめ' }, met(1)]), 1)!.pass).toBe(false)
  })

  it('厳しさ：ふつうは、重大な問題があれば不合格。厳しめは、小さな問題でも不合格。甘めは、条件だけで決める', () => {
    const minor = verdict([met(1)], [{ severity: 'minor', note: '言い回しが固い' }])
    const major = verdict([met(1)], [{ severity: 'major', note: '結論が抜けている' }])
    expect(parseReview(minor, 1, 'normal')!.pass).toBe(true)
    expect(parseReview(major, 1, 'normal')!.pass).toBe(false)
    expect(parseReview(minor, 1, 'strict')!.pass).toBe(false)
    expect(parseReview(major, 1, 'lenient')!.pass).toBe(true)
    // 重さが書いていない問題・文字だけの問題は、重大として扱う（甘く見ない）
    expect(parseReview(verdict([met(1)], [{ note: '重さが無い' }, '文字だけ']), 1)).toMatchObject({ pass: false, issues: [{ severity: 'major' }, { severity: 'major', note: '文字だけ' }] })
    // どの厳しさでも、条件が満たされていなければ、不合格
    expect(parseReview(verdict([{ index: 1, met: false, evidence: 'x' }]), 1, 'lenient')!.pass).toBe(false)
  })

  it('完成の条件を、1つずつに分ける。作業者に返す理由は、満たしていない条件と、問題', () => {
    expect(criteriaOf('- 特徴が3つある\n・出典がある\n3. 日本語で書いてある\n\n  * 余計な行が無い')).toEqual(['特徴が3つある', '出典がある', '日本語で書いてある', '余計な行が無い'])
    expect(criteriaOf('400字以上')).toEqual(['400字以上'])
    expect(formatCriteria(['a', ' b  c '])).toBe('- a\n- b c')
    const review = parseReview(verdict([met(1), { index: 2, met: false, evidence: '出典が1つも無い' }, { index: 3, met: false, evidence: '' }], [{ severity: 'minor', note: '見出しが長い' }], '2つ直してください'), 3)!
    expect(rejectionText(['特徴が3つある', '出典がある', '日本語'], review)).toBe(
      ['満たしていない条件：', '- 条件2「出典がある」：出典が1つも無い', '- 条件3「日本語」：成果物から、確かめられませんでした', '元の依頼に照らした問題：', '- （軽い）見出しが長い', 'まとめ：2つ直してください'].join('\n'),
    )
    // 前の形の不合格は、理由を、そのまま返す
    expect(rejectionText(['a'], { pass: false, reason: '特徴が2つしかない' })).toBe('特徴が2つしかない')
  })

  it('マネージャーが書く完成の条件は、3〜5個の箇条書き。足りない・多すぎる計画は、読まない（出し直させる）', () => {
    const task = (doneCriteria: unknown): string => JSON.stringify({ tasks: [{ id: 't1', seat: '調査係', instruction: 'x', doneCriteria, dependsOn: [] }] })
    expect(parsePlan(task(['a', 'b', 'c']), [w1])).toMatchObject({ ok: true, plan: { tasks: [{ doneCriteria: '- a\n- b\n- c' }] } })
    expect(parsePlan(task(['a', 'b', 'c', 'd', 'e']), [w1]).ok).toBe(true)
    // 1つの文字列で来ても、行ごとの箇条書きなら、読む
    expect(parsePlan(task('- a\n- b\n- c'), [w1]).ok).toBe(true)
    for (const bad of [['a', 'b'], ['a', 'b', 'c', 'd', 'e', 'f'], 'よくできていること', ['a', '', ' ']]) {
      expect(parsePlan(task(bad), [w1]), JSON.stringify(bad)).toMatchObject({ ok: false, error: { code: 'bad_criteria', detail: 't1' } })
    }
    // 空のものは、前と同じ理由
    expect(parsePlan(task([]), [w1])).toMatchObject({ ok: false, error: { code: 'empty_field' } })
  })
})

describe('マネージャー型の設定', () => {
  it('役割分担でマネージャーを選ぶとマネージャー型。ステップは実行しながら作る', () => {
    expect(resolveMode(cfg(), 3)).toBe('manager')
    expect(resolveMode(cfg({ parallel: true }), 3)).toBe('manager')
    expect(buildSteps(cfg(), seats)).toEqual([])
    expect(countCalls(cfg(), seats)).toEqual({ min: 1, max: 2 })
  })

  it('マネージャー以外の席が作業者。席が1つなら兼任。指定がなければ先頭の席', () => {
    expect(managerSetup(cfg(), seats)).toEqual({ manager: m, workers: [w1, w2] })
    expect(managerSetup(cfg({ managerSeatId: 'w2' }), seats)).toEqual({ manager: w2, workers: [m, w1] })
    expect(managerSetup(cfg({ managerSeatId: null }), seats)?.manager).toBe(m)
    expect(managerSetup(cfg(), [m])).toEqual({ manager: m, workers: [m] })
    expect(managerSetup(cfg(), [])).toBeNull()
  })

  it('承認後の呼び出し回数：最小は 作業＋確認＋報告、最大は全タスクが上限まで差し戻され、確認も毎回出し直し', () => {
    expect(countManagerCalls(plan, 2)).toEqual({ min: 7, max: 28 })
    expect(countManagerCalls(plan, 0)).toEqual({ min: 7, max: 10 })
    expect(countManagerCalls(plan, 5)).toEqual({ min: 7, max: 55 })
    // 0.6.14：上限は 99 回まで。無制限（-1）は、既定の 2 回で見込む
    expect(countManagerCalls(plan, 99)).toEqual({ min: 7, max: 901 })
    expect(countManagerCalls(plan, UNLIMITED)).toEqual({ min: 7, max: 28 })
  })

  it('タスクの状態は決めた遷移だけを許す', () => {
    expect(canTransitionTask('waiting', 'working')).toBe(true)
    expect(canTransitionTask('reviewing', 'rejected')).toBe(true)
    expect(canTransitionTask('rejected', 'reviewing')).toBe(true)
    expect(canTransitionTask('done', 'working')).toBe(false)
    expect(canTransitionTask('waiting', 'done')).toBe(false)
    expect(canTransitionTask('reviewing', 'unverified')).toBe(true)
    expect(canTransitionTask('unverified', 'done')).toBe(true)
    expect(canTransitionTask('unverified', 'rejected')).toBe(true)
    expect(canTransitionTask('unverified', 'working')).toBe(false)
  })
})

describe('1. 計画', () => {
  it('マネージャーは会話の記録と作業者の一覧を見て、計画をJSONで出す', async () => {
    const p = createMockProvider({ respond: () => planJson })
    const ctx = ctxOf(p)
    const r = await planWithManager(ctx, cfg())
    expect(r).toMatchObject({ ok: true, plan: { tasks: plan.tasks } })
    // 計画には、作ったときの作業者の名刺が付く（承認の画面で、要る機能と突き合わせる）
    expect(r.ok && r.plan.cards?.map((c) => c.name)).toEqual(['調査係', '執筆係'])
    expect(p.requests).toHaveLength(1)
    const req = p.requests[0]
    expect(sys(req)).toContain('全体の品質に責任を持ってください。')
    // 作業者の名刺：名前・会社とモデル・種類・使える機能・役割
    expect(sys(req)).toContain('- 「調査係」 ')
    expect(sys(req)).toContain('役割：事実を調べてください。')
    expect(sys(req)).toContain('役割：（指定なし）')
    expect(sys(req)).toContain('種類：チャット')
    expect(sys(req)).toContain('needs に書ける機能')
    expect(sys(req)).not.toContain('「マネージャー」 ')
    expect(req.messages[1].content).toContain('[ユーザー]\n新製品の紹介記事を作って')
    expect(ctx.transcript[ctx.transcript.length - 1]).toMatchObject({ kind: 'plan', seatId: 'm' })
  })

  it('JSONとして読めなければ、理由を伝えて1回だけ出し直させる', async () => {
    const p = createMockProvider({ respond: (_r, i) => (i === 0 ? '計画を考えました！' : planJson) })
    const r = await planWithManager(ctxOf(p), cfg())
    expect(r.ok).toBe(true)
    expect(p.requests).toHaveLength(2)
    const retry = p.requests[1].messages
    expect(retry[retry.length - 2]).toEqual({ role: 'assistant', content: '計画を考えました！' })
    expect(retry[retry.length - 1].role).toBe('user')
    expect(retry[retry.length - 1].content).toContain('JSONとして読めません')
  })

  it('2回とも読めなければ、エラーにして作業を始めない', async () => {
    const p = createMockProvider({ respond: () => '{"tasks": []}' })
    const r = await planWithManager(ctxOf(p), cfg())
    expect(r).toMatchObject({ ok: false, outcome: 'failed', error: { code: 'no_tasks' } })
    expect(p.requests).toHaveLength(2)
  })

  it('計画の呼び出しが失敗・停止したときは、出し直さない', async () => {
    const failing = createMockProvider({ respond: () => ({ text: '', error: 'boom' }) })
    expect(await planWithManager(ctxOf(failing), cfg())).toMatchObject({
      ok: false,
      outcome: 'failed',
      message: 'boom',
    })
    const ac = new AbortController()
    ac.abort()
    const p = createMockProvider()
    expect(await planWithManager(ctxOf(p, { signal: ac.signal }), cfg())).toMatchObject({
      ok: false,
      outcome: 'stopped',
    })
    expect(p.requests).toHaveLength(0)
  })
})

describe('3〜5. 作業・確認・最終報告', () => {
  const run = async (p: Provider, config = cfg(), over: Partial<RunContextOptions> = {}) => {
    const boards: TaskState[][] = []
    const ctx = ctxOf(p, over)
    const r = await executePlan(ctx, {
      plan,
      config,
      request: '新製品の紹介記事を作って',
      onBoard: (b) => boards.push(b),
    })
    return { ...r, ctx, boards }
  }

  it('作業者に渡すのは、指示書と先行タスクの成果物だけ（会話の記録は渡さない）', async () => {
    const p = worker()
    await run(p)
    const works = p.requests.filter(isWork)
    expect(works).toHaveLength(3)
    for (const req of works) {
      expect(req.messages.map((x) => x.role)).toEqual(['system', 'user'])
      expect(JSON.stringify(req.messages)).not.toContain('新製品の紹介記事を作って')
    }
    expect(works[0].messages[0].content).toContain('事実を調べてください。')
    expect(works[0].messages[1].content).toBe('# 指示書\n製品の特徴を3つ調べる\n\n# 完成の条件\n- 特徴が3つある\n- 特徴が3つある（その2）\n- 特徴が3つある（その3）')
    expect(works[2].messages[1].content).toContain(
      '# 先行タスクの成果物\n## t1\n成果物(製品の特徴を3つ調べる)\n\n## t2\n成果物(見出し案を5つ作る)',
    )
  })

  it('並列なしなら1つずつ、先行タスクが終わってから実行する', async () => {
    const p = worker()
    const { outcome, board } = await run(p)
    expect(p.maxConcurrent).toBe(1)
    expect(outcome).toBe('completed')
    expect(board.map((s) => s.status)).toEqual(['done', 'done', 'done'])
    // 作業→確認 を t1, t2, t3 の順に、最後に最終報告
    expect(p.requests.map(kindOf)).toEqual(['work', 'review', 'work', 'review', 'work', 'review', 'report'])
  })

  it('並列＋役割分担なら、互いに依存しないタスクを同時に実行する', async () => {
    const p = worker()
    const { outcome } = await run(p, cfg({ parallel: true }))
    expect(outcome).toBe('completed')
    expect(p.maxConcurrent).toBe(2)
    expect(p.requests.filter(isWork).map(instructionOf)[2]).toBe('特徴と見出しを使って記事を書く')
  })

  it('マネージャーは成果物を完成の条件に照らして確認する', async () => {
    const p = worker()
    await run(p)
    const rev = p.requests.find(isReview)!
    expect(rev.messages[0].content).toContain('全体の品質に責任を持ってください。')
    expect(rev.messages[1].content).toContain('## 完成の条件（番号で答える）\n1. 特徴が3つある\n2. 特徴が3つある（その2）')
    expect(rev.messages[1].content).toContain('## 成果物\n成果物(製品の特徴を3つ調べる)')
  })

  it('不合格なら理由を付けて差し戻し、作業者は理由を見てやり直す', async () => {
    const p = worker((req, n) =>
      taskIdOf(req) === 't1' && n === 1 ? '{"pass": false, "reason": "特徴が2つしかない"}' : PASS,
    )
    const { board, boards, outcome } = await run(p)
    expect(outcome).toBe('completed')
    expect(board[0]).toMatchObject({
      status: 'done',
      attempts: 2,
      rejects: 1,
      deliverable: '成果物(製品の特徴を3つ調べる)・修正1',
    })
    const t1Statuses = boards.map((b) => b[0].status).filter((s, i, a) => s !== a[i - 1])
    expect(t1Statuses).toEqual(['working', 'reviewing', 'rejected', 'reviewing', 'done'])
    const rework = p.requests.filter(isWork)[1].messages
    expect(rework.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(rework[3].content).toContain('特徴が2つしかない')
  })

  it('差し戻しはタスクごとに上限まで。上限に達したら、不合格のまま採用して先へ進む', async () => {
    const p = worker((req) => (taskIdOf(req) === 't1' ? '{"pass": false, "reason": "まだ足りない"}' : PASS))
    const { board, outcome } = await run(p, cfg({ maxRejects: 2 }))
    expect(outcome).toBe('completed')
    expect(board[0]).toMatchObject({ status: 'done', attempts: 3, rejects: 2, forced: true })
    expect(p.requests.filter((r) => isWork(r) && instructionOf(r).includes('製品の特徴'))).toHaveLength(3)
    expect(p.requests[p.requests.length - 1].messages[1].content).toContain('不合格のまま採用')
  })

  it('差し戻し回数を0にすると、不合格でもやり直さない', async () => {
    const p = worker(() => '{"pass": false, "reason": "だめ"}')
    const { board } = await run(p, cfg({ maxRejects: 0 }))
    expect(board.map((s) => s.attempts)).toEqual([1, 1, 1])
    expect(board.every((s) => s.forced)).toBe(true)
  })

  // 0.6.14：差し戻しの「無制限」
  it('差し戻しが無制限（-1）なら、上限（99）を超えても止めず、合格するまで続ける', async () => {
    let t1 = 0
    const p = worker((req) => (taskIdOf(req) === 't1' && ++t1 <= 6 ? '{"pass": false, "reason": "まだ足りない"}' : PASS))
    const { board, boards, outcome } = await run(p, cfg({ maxRejects: UNLIMITED }))
    expect(outcome).toBe('completed')
    expect(board[0]).toMatchObject({ status: 'done', attempts: 7, rejects: 6 })
    expect(board[0].forced).toBeFalsy()
    // 同じ条件の不合格が、何回続いたかを数えている（知らせに使う）
    expect(Math.max(...boards.map((b) => b[0].failStreak ?? 0))).toBe(6)
  })

  it('数で決めたときは、今までどおり、その回数で止めて先へ進む（無制限の作りで変わらない）', async () => {
    const p = worker((req) => (taskIdOf(req) === 't1' ? '{"pass": false, "reason": "まだ足りない"}' : PASS))
    const { board } = await run(p, cfg({ maxRejects: 3 }))
    expect(board[0]).toMatchObject({ status: 'done', attempts: 4, rejects: 3, forced: true })
  })

  it('満たしていない条件が変わったら、続けての不合格の数は 1 から数え直す', async () => {
    let t1 = 0
    const fail = (i: number) => JSON.stringify({ criteria: [1, 2, 3].map((n) => ({ index: n, met: n !== i, evidence: 'ok' })), issues: [], summary: 'だめ' })
    const p = worker((req) => {
      if (taskIdOf(req) !== 't1') return PASS
      t1 += 1
      return t1 <= 2 ? fail(1) : t1 === 3 ? fail(2) : PASS
    })
    const { boards } = await run(p, cfg({ maxRejects: UNLIMITED }))
    const streaks = boards.map((b) => b[0]).filter((s) => s.status === 'rejected').map((s) => s.failStreak)
    expect(streaks.filter((s, i) => s !== streaks[i - 1])).toEqual([1, 2, 1])
  })

  it('最後に、マネージャーが依頼と全成果物を見て最終報告を書く', async () => {
    const p = worker()
    const { ctx } = await run(p)
    const report = p.requests[p.requests.length - 1]
    expect(isReport(report)).toBe(true)
    expect(report.messages[1].content).toContain('# ユーザーの依頼\n新製品の紹介記事を作って')
    for (const id of ['t1', 't2', 't3']) expect(report.messages[1].content).toContain(`## ${id}（担当：`)
    expect(ctx.transcript[ctx.transcript.length - 1]).toMatchObject({
      kind: 'report',
      seatId: 'm',
      content: '最終報告です',
    })
    expect(ctx.transcript.filter((e) => e.kind === 'task').map((e) => [e.taskId, e.attempt])).toEqual([
      ['t1', 1],
      ['t2', 1],
      ['t3', 1],
    ])
  })

  it('予算を超えたら、残りのタスクも最終報告も止める', async () => {
    const p = createMockProvider({
      respond: (req) => ({ text: isReview(req) ? PASS : 'x', costUsd: 0.3 }),
    })
    const { outcome, board, ctx } = await run(p, cfg(), { budgetUsd: 0.5 })
    expect(outcome).toBe('budget_exceeded')
    expect(ctx.calls).toBe(2)
    expect(board.map((s) => s.status)).toEqual(['done', 'aborted', 'aborted'])
    expect(board[1].abortReason).toBe('budget_exceeded')
  })

  it('計画で使った額を引き継いで、予算を判定する', async () => {
    const p = worker()
    const { outcome, ctx } = await run(p, cfg(), { budgetUsd: 0.5, spentUsd: 0.6 })
    expect(outcome).toBe('budget_exceeded')
    expect(ctx.calls).toBe(0)
  })

  it('停止すると、実行中の通信を中断し、残りのタスクを中止にする', async () => {
    const p = createMockProvider({ respond: () => '長い成果物'.repeat(50), delayMs: 5 })
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 15)
    const { outcome, board } = await run(p, cfg({ parallel: true }), { signal: ac.signal })
    expect(outcome).toBe('stopped')
    expect(board.every((s) => s.status === 'aborted')).toBe(true)
    expect(p.requests.some(isReport)).toBe(false)
  })

  it('作業が失敗したタスクと、それに依存するタスクは中止。残りで最終報告を書く', async () => {
    const p = createMockProvider({
      respond: (req) => {
        if (isReview(req)) return PASS
        if (isReport(req)) return '報告'
        return instructionOf(req).includes('製品の特徴を3つ') ? { text: '', error: 'boom' } : '成果物'
      },
    })
    const { outcome, board } = await run(p)
    expect(board.map((s) => [s.status, s.abortReason])).toEqual([
      ['aborted', 'error'],
      ['done', undefined],
      ['aborted', 'dependency'],
    ])
    expect(outcome).toBe('completed')
    expect(p.requests[p.requests.length - 1].messages[1].content).toContain('状態：中止')
  })

  it('0.6.65：人が見ていない実行は、報告の前に、失敗で止まった作業をもう一度だけやる。終わっていない作業は、報告に数えて渡す', async () => {
    let tries = 0
    const p = createMockProvider({
      respond: (req) => {
        if (isReview(req)) return PASS
        if (isReport(req)) return '報告'
        if (instructionOf(req).includes('製品の特徴を3つ')) return ++tries === 1 ? { text: '', error: 'boom' } : '特徴'
        return '成果物'
      },
    })
    const ctx = ctxOf(p)
    const r = await executePlan(ctx, { plan, config: cfg(), request: '依頼', unattended: true })
    expect(tries).toBe(2)
    expect(r.board.map((s) => s.status)).toEqual(['done', 'done', 'done'])
    expect(r.outcome).toBe('completed')
    expect(r.unfinished).toBeUndefined()
    // 2度目も失敗すれば、もうやらない。終わっていない作業を、報告に数えて渡す
    const q = createMockProvider({
      respond: (req) => {
        if (isReview(req)) return PASS
        if (isReport(req)) return '報告'
        return instructionOf(req).includes('製品の特徴を3つ') ? { text: '', error: 'boom' } : '成果物'
      },
    })
    const r2 = await executePlan(ctxOf(q), { plan, config: cfg(), request: '依頼', unattended: true })
    expect(q.requests.filter((x) => isWork(x) && instructionOf(x).includes('製品の特徴を3つ')).length).toBe(2)
    expect(r2.unfinished?.map((u) => [u.taskId, u.status])).toEqual([
      ['t1', 'aborted'],
      ['t3', 'aborted'],
    ])
    const report = q.requests.find(isReport)!.messages[1].content
    expect(report).toContain('# 終わっていない作業（アプリが数えたもの。全部で 2 件）')
    expect(report).toContain('## 残り')
    // 人が見ている実行は、やり直さない
    let once = 0
    const s = createMockProvider({
      respond: (req) => {
        if (isReview(req)) return PASS
        if (isReport(req)) return '報告'
        return instructionOf(req).includes('製品の特徴を3つ') ? (once++, { text: '', error: 'boom' }) : '成果物'
      },
    })
    await executePlan(ctxOf(s), { plan, config: cfg(), request: '依頼' })
    expect(once).toBe(1)
  })

  it('0.6.65：報告に書かれていない、終わっていない作業を見つける', () => {
    const left = unfinishedTasks([
      { taskId: 't1', status: 'done' },
      { taskId: 't2', status: 'aborted', abortReason: 'error', error: 'boom' },
      { taskId: 't10', status: 'aborted', abortReason: 'dependency' },
    ] as TaskState[])
    expect(left).toEqual([
      { taskId: 't2', status: 'aborted', reason: 'error：boom' },
      { taskId: 't10', status: 'aborted', reason: 'dependency' },
    ])
    expect(missingFromReport('## 残り\n- t2：失敗', left).map((u) => u.taskId)).toEqual(['t10'])
    // t1 は t10 の一部としては数えない
    expect(missingFromReport('t1 と t2 と t10', left)).toEqual([])
    expect(missingFromReport('t100 だけ', left).map((u) => u.taskId)).toEqual(['t2', 't10'])
  })

  it('全タスクが中止なら、最終報告を書かずに失敗とする', async () => {
    const p = createMockProvider({ respond: () => ({ text: '', error: 'boom' }) })
    const { outcome } = await run(p)
    expect(outcome).toBe('failed')
    expect(p.requests.some(isReport)).toBe(false)
  })
})

describe('マネージャー型の予算の事前判定', () => {
  const info = { id: 'mock/model', name: 'm', promptPrice: 0, completionPrice: 0.001 }

  it('並列のタスクも、最大費用の合計が予算に収まる分しか同時に始めない', async () => {
    const p = createMockProvider({ respond: (req) => ({ text: isReview(req) ? PASS : 'x', costUsd: 0.01 }), delayMs: 1 })
    // 出力上限 100 × 0.001 = 1回あたり最大 0.1ドル。予算 0.17 では、同時に2つは始められない
    const ctx = ctxOf(p, { budgetUsd: 0.17, maxTokens: 100, modelInfo: () => info })
    const r = await executePlan(ctx, { plan, config: cfg({ parallel: true }), request: '依頼' })
    expect(p.maxConcurrent).toBe(1)
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.board[1]).toMatchObject({ status: 'aborted', abortReason: 'budget_exceeded', attempts: 0 })
    expect(ctx.budgetBlock?.seatName).toBe('執筆係')
    expect(ctx.spentUsd).toBeLessThanOrEqual(0.17)
  })

  it('計画の呼び出しも、予算に収まらなければ始めない', async () => {
    const p = createMockProvider({ respond: () => planJson })
    const ctx = ctxOf(p, { budgetUsd: 0.05, maxTokens: 100, modelInfo: () => info })
    expect(await planWithManager(ctx, cfg())).toMatchObject({ ok: false, outcome: 'budget_exceeded' })
    expect(p.requests).toHaveLength(0)
  })

  it('並列なしなら、1つずつなので同じ予算で最後まで進む', async () => {
    const p = createMockProvider({ respond: (req) => ({ text: isReview(req) ? PASS : 'x', costUsd: 0.01 }), delayMs: 1 })
    // 7回目の前で使った額は 0.06。最大費用 0.1 を足しても 0.17 に収まる
    const ctx = ctxOf(p, { budgetUsd: 0.17, maxTokens: 100, modelInfo: () => info })
    const r = await executePlan(ctx, { plan, config: cfg(), request: '依頼' })
    expect(r.outcome).toBe('completed')
    expect(ctx.calls).toBe(7)
  })
})

describe('確認結果が読めないとき', () => {
  const UNREADABLE = 'たぶん大丈夫だと思います'
  const start = async (p: Provider, config = cfg(), board?: TaskState[]) => {
    const boards: TaskState[][] = []
    const ctx = ctxOf(p)
    const r = await executePlan(ctx, {
      plan,
      config,
      request: '新製品の紹介記事を作って',
      board,
      onBoard: (b) => boards.push(b),
    })
    return { ...r, ctx, boards }
  }
  /** t1 の確認だけ、最初の n 回は読めない返事をするモック */
  const flaky = (unreadableTimes: number) => {
    let t1Reviews = 0
    return worker((req) => (taskIdOf(req) === 't1' && ++t1Reviews <= unreadableTimes ? UNREADABLE : PASS))
  }

  it('1回だけ出し直させ、読めたらその結果に従う（合格扱いにはしない）', async () => {
    const p = flaky(1)
    const { outcome, board } = await start(p)
    expect(outcome).toBe('completed')
    expect(board[0]).toMatchObject({ status: 'done', attempts: 1 })
    expect(board[0].acceptedUnverified).toBeUndefined()
    const t1Reviews = p.requests.filter((r) => isReview(r) && taskIdOf(r) === 't1')
    expect(t1Reviews).toHaveLength(2)
    const retry = t1Reviews[1].messages
    expect(retry.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(retry[2].content).toBe(UNREADABLE)
    expect(retry[3].content).toContain('読み取れませんでした')
  })

  it('出し直しても読めなければ「確認不能」にし、依存するタスクも最終報告も始めずに、ユーザーの判断を待つ', async () => {
    const p = flaky(2)
    const { outcome, board } = await start(p)
    expect(outcome).toBe('needs_decision')
    expect(board.map((s) => s.status)).toEqual(['unverified', 'done', 'waiting'])
    expect(board[0]).toMatchObject({ reason: UNREADABLE, deliverable: '成果物(製品の特徴を3つ調べる)' })
    expect(p.requests.filter((r) => isReview(r) && taskIdOf(r) === 't1')).toHaveLength(2)
    expect(p.requests.some(isReport)).toBe(false)
    // 依存しない t2 は、止めずに進める
    expect(p.requests.some((r) => isWork(r) && instructionOf(r) === '見出し案を5つ作る')).toBe(true)
    expect(p.requests.some((r) => isWork(r) && instructionOf(r).startsWith('特徴と見出し'))).toBe(false)
  })

  it('「採用」を選ぶと完了になり、再開して残りのタスクと最終報告へ進む。報告にその旨が入る', async () => {
    const p = flaky(2)
    const paused = await start(p)
    const decided = decideUnverified(paused.board, 't1', 'accept')
    expect(decided[0]).toMatchObject({ status: 'done', acceptedUnverified: true })
    expect(hasUnverified(decided)).toBe(false)
    const before = p.requests.length
    const resumed = await start(p, cfg(), decided)
    expect(resumed.outcome).toBe('completed')
    expect(resumed.board.map((s) => s.status)).toEqual(['done', 'done', 'done'])
    // 終わっているタスクはやり直さない
    expect(p.requests.slice(before).map(kindOf)).toEqual(['work', 'review', 'report'])
    expect(p.requests[p.requests.length - 1].messages[1].content).toContain('ユーザーの判断で採用')
  })

  it('「やり直し」を選ぶと、作業者が前の成果物と理由を受け取ってやり直し、もう一度確認される', async () => {
    const p = flaky(2)
    const paused = await start(p)
    const decided = decideUnverified(paused.board, 't1', 'redo')
    expect(decided[0]).toMatchObject({ status: 'rejected', rejects: 1 })
    const before = p.requests.length
    const resumed = await start(p, cfg(), decided)
    expect(resumed.outcome).toBe('completed')
    expect(resumed.board[0]).toMatchObject({ status: 'done', attempts: 2, rejects: 1 })
    const redo = p.requests[before]
    expect(isWork(redo)).toBe(true)
    expect(redo.messages.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(redo.messages[2].content).toBe('成果物(製品の特徴を3つ調べる)')
    expect(redo.messages[3].content).toContain('ユーザーがやり直しを指示')
    expect(redo.messages[3].content).toContain(UNREADABLE)
  })

  it('確認不能が複数あるときは、全部に答えるまで判断待ちのまま', async () => {
    const p = worker(() => UNREADABLE)
    const paused = await start(p, cfg({ parallel: true }))
    expect(paused.outcome).toBe('needs_decision')
    expect(paused.board.map((s) => s.status)).toEqual(['unverified', 'unverified', 'waiting'])
    const one = decideUnverified(paused.board, 't1', 'accept')
    expect(hasUnverified(one)).toBe(true)
    expect(hasUnverified(decideUnverified(one, 't2', 'accept'))).toBe(false)
    // 確認不能でないタスクには効かない
    expect(decideUnverified(one, 't3', 'accept')[2].status).toBe('waiting')
  })
})

describe('マネージャー型のあとの履歴', () => {
  it('あとのターンには依頼と最終報告だけを渡す（計画・個々の成果物・確認は入れない）', () => {
    const t = [
      userEntry('記事を作って'),
      seatEntry(m, planJson, { kind: 'plan' }),
      seatEntry(w1, '成果物A', { kind: 'task', taskId: 't1' }),
      seatEntry(m, PASS, { kind: 'review', taskId: 't1' }),
      seatEntry(m, '最終報告です', { kind: 'report' }),
      userEntry('もう少し短く'),
    ]
    const forWorker = buildMessages({ seat: w1, transcript: t, view: 'all' })
    expect(forWorker.slice(1)).toEqual([
      { role: 'user', content: '[ユーザー]\n記事を作って\n\n[マネージャー]\n最終報告です\n\n[ユーザー]\nもう少し短く' },
    ])
    const forManager = buildMessages({ seat: m, transcript: t, view: 'all' })
    expect(forManager.slice(1).map((x) => x.role)).toEqual(['user', 'assistant', 'user'])
    expect(forManager[2].content).toBe('最終報告です')
  })
})
