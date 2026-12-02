import { describe, expect, it } from 'vitest'
import { createFakeAgentRunner, type FakeAgentOptions, type IntegrationBuild, type IntegrationCheck, type IntegrationRunner, type PlaceFile } from './agents'
import { applyCheckpoint, executePlan, type CheckpointDecision, type CheckpointInbox, type Finishing, type TaskState } from './manager'
import { createMockProvider } from './mock'
import { mergeManagerNote, noteAdditions, humanEdit, emptyNote, type WorkNote } from './notes'
import { parsePlan, type Plan } from './plan'
import type { FileExcerpt } from './prompts'
import { DEFAULT_MODE } from './presets'
import { RunContext, type RunContextOptions } from './runner'
import { idGen, seat, userEntry } from './testUtil'
import type { ChatRequest, ModeConfig, Seat } from './types'

// 0.4.0：仕上げ（全部の作業を合わせた結果の確認）・止めて見るところ・作業ノート。本物のエージェントと git は使わない

const agentSeat = (id: string, name: string, kind: string): Seat => ({ id, name, providerId: 'agent', modelId: kind })
const m = seat('m', 'マネージャー')
const a = agentSeat('a', '実装係', 'claude')
const b = agentSeat('b', '実装係2', 'codex')
const w = seat('w', '絵係')
const cfg = (over: Partial<ModeConfig> = {}): ModeConfig => ({ ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm', parallel: true, ...over })
const task = (id: string, seatId: string, dependsOn: string[] = [], extra: Record<string, unknown> = {}) => ({ id, seatId, instruction: `${id} を実装する`, doneCriteria: 'テストが通る', dependsOn, ...extra })
const OVERALL = ['ゲームが動く', '画像が出る', 'テストが通る']

const sys = (req: ChatRequest): string => req.messages[0].content
const user = (req: ChatRequest): string => String(req.messages[1]?.content ?? '')
const verdict = (met: boolean[]): string => JSON.stringify({ criteria: met.map((x, i) => ({ index: i + 1, met: x, evidence: x ? '差分で確かめた' : '見当たらない' })), issues: [], summary: 'ok' })
const PASS = verdict([true, true, true, true, true])

interface Script {
  overall?: (n: number) => string
  note?: () => string
  repair?: () => string
}

const provider = (script: Script = {}) => {
  let overall = 0
  return createMockProvider({
    delayMs: 1,
    respond: (req) => {
      const s = sys(req)
      if (s.includes('合わせた結果を直す作業')) return script.repair?.() ?? '{"seat":"実装係","instruction":"画像を表示する","doneCriteria":["画像が出る","テストが通る","印が無い"]}'
      if (s.includes('全部の作業を合わせた結果')) return (script.overall ?? (() => PASS))(++overall)
      if (s.includes('作業ノート')) return script.note?.() ?? '{"decisions":"- 画像は images/ に置く","progress":"- 1回目：できた","artifacts":"- images/back.png"}'
      if (s.includes('"criteria"')) return PASS
      if (s.includes('最終報告')) return '最終報告です'
      return '作業の成果物\n\n## ノートに足すこと\n- 裏面は青'
    },
  })
}

/** 疑似の仕上げ：build の返事を順に返す。呼ばれたことを控える */
const integration = (builds: IntegrationBuild[] = [], left: string[][] = []) => {
  const calls: { op: string; args: unknown[] }[] = []
  let n = 0
  let k = 0
  const runner: IntegrationRunner = {
    async build(runId, taskIds, files) {
      calls.push({ op: 'build', args: [runId, taskIds, files] })
      return builds[n++] ?? { ok: true, conflict: null, merged: taskIds, placed: files.map((f) => f.path) }
    },
    async check(): Promise<IntegrationCheck> {
      calls.push({ op: 'check', args: [] })
      return { test: { command: 'npm test', passed: true, exitCode: 0, timedOut: false, output: 'ok' }, diff: { diff: 'diff --git a/game.js b/game.js\n+x\n', truncated: false, files: ['game.js'], additions: 1, deletions: 0 } }
    },
    async prepareFix(runId, fixId, taskId) {
      calls.push({ op: 'prepareFix', args: [runId, fixId, taskId] })
      return ['game.js']
    },
    async mergeFix(runId, fixId) {
      calls.push({ op: 'mergeFix', args: [runId, fixId] })
      return left[k++] ?? []
    },
  }
  return { runner, calls }
}

const run = async (
  plan: Plan,
  options: { integ?: IntegrationRunner; script?: Script; board?: TaskState[]; note?: WorkNote; checkpoints?: CheckpointInbox; over?: Partial<RunContextOptions>; fakeDelay?: number; fakeRespond?: FakeAgentOptions['respond']; previous?: { name: string; deliverable: string }[]; excerpts?: FileExcerpt[] } = {},
) => {
  const fake = createFakeAgentRunner({ delayMs: options.fakeDelay ?? 0, ...(options.fakeRespond ? { respond: options.fakeRespond } : {}) })
  const api = provider(options.script)
  const finishings: Finishing[] = []
  const notes: WorkNote[] = []
  const plans: Plan[] = []
  const ctx = new RunContext({
    runId: 'r1',
    seats: [m, a, b, w],
    transcript: [userEntry('神経衰弱を作って')],
    resolveProvider: () => api,
    budgetUsd: 10,
    newId: idGen(),
    agents: fake,
    ...(options.integ ? { integration: options.integ } : {}),
    ...options.over,
  })
  const result = await executePlan(ctx, {
    plan,
    config: cfg(),
    request: '神経衰弱を作って',
    board: options.board,
    note: options.note,
    previous: options.previous,
    checkpoints: options.checkpoints,
    ...(options.excerpts ? { excerpts: async () => options.excerpts! } : {}),
    onFinishing: (f) => finishings.push(f),
    onNote: (n) => notes.push(n),
    onPlan: (p) => plans.push(p),
  })
  return { ...result, fake, api, finishings, notes, plans }
}

describe('仕上げ：全部の作業を合わせた結果で、確かめる', () => {
  it('合わせて、テストを動かし、全体の条件を判定する。報告には、判定を添える', async () => {
    const integ = integration()
    const r = await run({ tasks: [task('t1', 'a'), task('t2', 'b')], overallCriteria: OVERALL }, { integ: integ.runner })
    expect(r.outcome).toBe('completed')
    expect(integ.calls.map((c) => c.op)).toEqual(['build', 'check'])
    expect(integ.calls[0].args[1]).toEqual(['t1', 't2'])
    expect(r.finishing).toMatchObject({ status: 'done', merged: true, conflicts: 0, rounds: 0 })
    expect(r.finishing?.verdicts?.map((v) => v.met)).toEqual([true, true, true])
    const report = r.api.requests.find((q) => sys(q).includes('最終報告'))!
    expect(user(report)).toContain('✓ 画像が出る')
  })

  it('画面で確かめる全体の条件は、仕上げでは判定せず、人が確かめる条件として出す。直す作業も作らない（ISSUES 238）', async () => {
    const integ = integration()
    const overall = ['ブラウザで開いたとき、スコアが黄色で表示される', 'index.html のスコアの fillStyle が黄色', 'テストが通る']
    const r = await run({ tasks: [task('t1', 'a')], overallCriteria: overall }, { integ: integ.runner, script: { overall: () => verdict([true, true]) } })
    expect(r.outcome).toBe('completed')
    // 判定させるのは、ファイルで確かめられる2つだけ
    const judged = r.api.requests.filter((q) => sys(q).includes('全部の作業を合わせた結果'))
    expect(judged).toHaveLength(1)
    expect(user(judged[0])).not.toContain('ブラウザで開いたとき')
    expect(user(judged[0])).toContain('fillStyle が黄色')
    expect(r.finishing).toMatchObject({ status: 'done', rounds: 0, fixes: [] })
    expect(r.finishing?.verdicts?.[0]).toMatchObject({ criterion: overall[0], met: true, human: true })
    expect(r.finishing?.verdicts?.[0].evidence).toContain('画面で確かめる条件')
    expect(r.plan?.tasks.some((t) => t.fix)).toBeFalsy()
    // 全部が画面の条件なら、判定の呼び出しもしない
    const only = await run({ tasks: [task('t1', 'a')], overallCriteria: ['ブラウザで開くと動く', 'コンソールにエラーが無い', '画面上でスコアが黄色'] }, { integ: integration().runner })
    expect(only.api.requests.some((q) => sys(q).includes('全部の作業を合わせた結果'))).toBe(false)
    expect(only.finishing?.verdicts?.every((v) => v.human)).toBe(true)
  })

  it('直す作業の指示を書くときに、計画と同じく、ファイルの中身（頭の部分）を渡す', async () => {
    const integ = integration()
    const excerpts: FileExcerpt[] = [{ path: 'index.html', text: '<canvas id="c"></canvas>\nctx.fillStyle = "#fff"', truncated: false, size: 40 }]
    const r = await run({ tasks: [task('t1', 'a')], overallCriteria: OVERALL }, { integ: integ.runner, excerpts, script: { overall: (n) => (n === 1 ? verdict([true, false, true]) : PASS) } })
    const repair = r.api.requests.find((q) => sys(q).includes('合わせた結果を直す作業'))!
    expect(user(repair)).toContain('## index.html')
    expect(user(repair)).toContain('ctx.fillStyle')
    expect(sys(repair)).toContain('ブラウザを開けません')
  })

  it('ぶつかったら、ぶつかった作業のエージェントに、直す作業を頼む。直したら、合わせ直す', async () => {
    const integ = integration([{ ok: false, conflict: { task: 't2', files: ['game.js'] }, merged: ['t1'], placed: [] }])
    const r = await run({ tasks: [task('t1', 'a'), task('t2', 'b')], overallCriteria: OVERALL }, { integ: integ.runner })
    expect(r.outcome).toBe('completed')
    expect(integ.calls.map((c) => c.op)).toEqual(['build', 'prepareFix', 'mergeFix', 'build', 'check'])
    // 直す作業は、計画の終わりに足す（担当は、ぶつかった作業のエージェント）。合わせた結果から始める
    expect(r.plan?.tasks.at(-1)).toMatchObject({ id: 'fix1', seatId: 'b', fix: { kind: 'conflict', task: 't2' } })
    expect(integ.calls[1].args).toEqual(['r1', 't3', 't2'])
    const job = r.fake.jobs.find((j) => j.taskId === 't3')!
    expect(job.dependsOn).toEqual(['integ'])
    expect(job.prompt).toContain('<<<<<<<')
    expect(r.finishing).toMatchObject({ status: 'done', conflicts: 1, rounds: 1, fixes: ['fix1'] })
    // 直す作業は、マネージャーが確認する（ほかの作業と同じ）
    expect(r.board.find((s) => s.taskId === 'fix1')?.status).toBe('done')
  })

  it('全体の条件を満たしていなければ、マネージャーが直す作業を書き、エージェントが直す。直ったら、終わる', async () => {
    const integ = integration()
    const r = await run(
      { tasks: [task('t1', 'a')], overallCriteria: OVERALL },
      { integ: integ.runner, script: { overall: (n) => (n === 1 ? verdict([true, false, true]) : PASS) } },
    )
    expect(r.outcome).toBe('completed')
    expect(r.plan?.tasks.at(-1)).toMatchObject({ id: 'fix1', seatId: 'a', instruction: '画像を表示する', fix: { kind: 'repair' } })
    expect(integ.calls.map((c) => c.op)).toEqual(['build', 'check', 'mergeFix', 'build', 'check'])
    expect(r.finishing).toMatchObject({ status: 'done', rounds: 1 })
    const repair = r.api.requests.find((q) => sys(q).includes('合わせた結果を直す作業'))!
    expect(user(repair)).toContain('画像が出る')
  })

  it('直す回数の上限まで直しても満たさなければ、満たしていない条件を、報告のいちばん上に書かせる', async () => {
    const integ = integration()
    const r = await run({ tasks: [task('t1', 'a')], overallCriteria: OVERALL }, { integ: integ.runner, script: { overall: () => verdict([true, false, true]) } })
    expect(r.outcome).toBe('completed')
    expect(r.finishing).toMatchObject({ status: 'failed', rounds: 3 })
    expect(r.finishing?.problem).toContain('上限')
    const report = r.api.requests.find((q) => sys(q).includes('最終報告'))!
    expect(sys(report)).toContain('満たしていない条件')
    expect(user(report)).toContain('✗ 画像が出る')
  })

  it('直す作業が、ファイルを何も変えなかったら、直す作業を重ねずに止め、人が確かめるよう書く（0.6.0 の試し：すでに満たしていた）', async () => {
    const integ = integration()
    const r = await run(
      { tasks: [task('t1', 'a')], overallCriteria: OVERALL },
      { integ: integ.runner, script: { overall: () => verdict([true, false, true]) }, fakeRespond: (job) => (job.taskId === 't1' ? {} : { files: {}, text: 'すでにそうなっていました' }) },
    )
    expect(r.outcome).toBe('completed')
    expect(r.finishing).toMatchObject({ status: 'failed', rounds: 1, fixes: ['fix1'] })
    expect(r.finishing?.problem).toContain('ファイルが何も変わりませんでした')
    expect(r.plan?.tasks.filter((t) => t.fix)).toHaveLength(1)
  })

  it('エージェントがいない（チャットの作業者だけ）ときは、成果物で、全体の条件を判定する', async () => {
    const r = await run({ tasks: [task('t1', 'w')], overallCriteria: OVERALL })
    expect(r.finishing).toMatchObject({ status: 'done' })
    const judge = r.api.requests.find((q) => sys(q).includes('全部の作業を合わせた結果'))!
    expect(user(judge)).toContain('作業の成果物')
  })
})

describe('チャットの作業者が作った画像を、エージェントの作業用のコピーに置く', () => {
  const image = { name: 'img1', ref: { id: 'small1', name: 'small.jpg', kind: 'image' as const, mime: 'image/jpeg', size: 10 }, source: { id: 'img1', name: 'back.png', kind: 'image' as const, mime: 'image/png', size: 100 } }

  it('計画で決めた場所（imageFiles）に置き、指示書に、置いた場所を書く。仕上げでも、合わせた結果に置く', async () => {
    const integ = integration()
    const plan: Plan = { tasks: [task('t1', 'w', [], { imageFiles: ['game/images/back.png'] }), task('t2', 'a', ['t1'])], overallCriteria: OVERALL }
    const board: TaskState[] = [
      { taskId: 't1', status: 'done', attempts: 1, rejects: 0, deliverable: '裏面の画像を作りました', images: [image] },
      { taskId: 't2', status: 'waiting', attempts: 0, rejects: 0 },
    ]
    const r = await run(plan, { integ: integ.runner, board })
    const job = r.fake.jobs[0]
    expect(job.files).toEqual<PlaceFile[]>([{ path: 'game/images/back.png', attachment: 'img1' }])
    expect(job.prompt).toContain('game/images/back.png（t1 の画像）')
    expect(r.board.find((s) => s.taskId === 't2')?.placed).toEqual(['game/images/back.png'])
    expect(integ.calls[0].args[2]).toEqual([{ path: 'game/images/back.png', attachment: 'img1' }])
  })
})

describe('止めて見るところ', () => {
  /** テストから、判断を入れる窓口 */
  const inbox = () => {
    const queue: CheckpointDecision[] = []
    const waiters: (() => void)[] = []
    const box: CheckpointInbox & { send(d: CheckpointDecision): void } = {
      take: () => queue.splice(0),
      next: () => new Promise((resolve) => waiters.push(resolve)),
      send: (d) => {
        queue.push(d)
        for (const w of waiters.splice(0)) w()
      },
    }
    return box
  }

  it('止める作業が終わると、それに頼る作業だけが待つ。差し戻すと、人の意見でやり直し、続けると、後の作業が始まる', async () => {
    const box = inbox()
    const plan: Plan = { tasks: [task('t1', 'w', [], { checkpoint: true }), task('t2', 'a', ['t1']), task('t3', 'b')] }
    let seen = 0
    const over: Partial<RunContextOptions> = {
      events: {
        onEntryEnd: (e) => {
          // t1 の確認が終わるたびに、人が判断する（1回目は差し戻し、2回目は続ける）
          if (e.kind === 'review' && e.taskId === 't1') {
            seen++
            setTimeout(() => box.send(seen === 1 ? { taskId: 't1', action: 'redo', notes: 'もっと明るく' } : { taskId: 't1', action: 'continue' }), 20)
          }
        },
      },
    }
    // t3（止める作業に頼らない）が長く動いているあいだに、人が判断する
    const r = await run(plan, { checkpoints: box, over, fakeDelay: 400 })
    expect(r.outcome).toBe('completed')
    const t1 = r.board.find((s) => s.taskId === 't1')!
    expect(t1).toMatchObject({ status: 'done', checkpoint: 'passed', humanRejects: 1 })
    // やり直しの依頼に、人の意見が入る
    const redo = r.api.requests.filter((q) => q.messages.some((x) => String(x.content).includes('もっと明るく')))
    expect(redo.length).toBeGreaterThan(0)
    // t3 は t1 に頼らないので、待たずに進む。t2 は、続けてから始まる
    expect(r.fake.jobs.map((j) => j.taskId)).toEqual(['t3', 't2'])
  })

  // 0.5.2 で本物で試して見つけた：仕上げの直す作業が許可を頼んで止まっても、終わったものとして合わせ、次の直す作業を作っていた
  const askingTools: Partial<RunContextOptions> = { seatTools: (s) => (s.providerId === 'agent' ? { access: { network: true, mcp: ['DB'] } } : {}) }
  it('仕上げの直す作業が、途中でネット・MCP を頼んだら、合わせずに人の判断を待つ。許すと、同じ直す作業を続けてから合わせる', async () => {
    const box = inbox()
    const integ = integration()
    const r = await run(
      { tasks: [task('t1', 'a')], overallCriteria: OVERALL },
      {
        integ: integ.runner,
        checkpoints: box,
        over: askingTools,
        script: { overall: (n) => (n === 1 ? verdict([true, false, true]) : PASS) },
        fakeRespond: (_job, i) => {
          if (i !== 1) return {}
          setTimeout(() => box.send({ taskId: 'fix1', action: 'grant' }), 20)
          return { text: '途中まで直しました。\nACCESS_NEEDED: mcp:DB — 表を読むため' }
        },
      },
    )
    expect(r.outcome).toBe('completed')
    // 止まったあいだは合わせない。許したあと、同じ直す作業（fix1）が続きから動いて、1回だけ合わせる
    expect(integ.calls.map((c) => c.op)).toEqual(['build', 'check', 'mergeFix', 'build', 'check'])
    expect(r.plan?.tasks.filter((t) => t.fix).map((t) => t.id)).toEqual(['fix1'])
    expect(r.plan?.tasks.find((t) => t.id === 'fix1')?.needs).toEqual(['mcp:DB'])
    const fixJobs = r.fake.jobs.slice(1)
    expect(fixJobs).toHaveLength(2)
    expect(fixJobs[1].access).toEqual({ network: false, mcp: ['DB'] })
    expect(r.finishing).toMatchObject({ status: 'done', rounds: 1, fixes: ['fix1'] })
    expect(r.board.find((s) => s.taskId === 'fix1')).toMatchObject({ status: 'done', checkpoint: undefined, accessAsk: undefined })
  })

  it('書き直しの承認を待つ作業は始めず、承認したら書き直して始める。仕上げの判定にも「人が変えたこと」を渡す（0.6.0 の試し）', async () => {
    const box = inbox()
    const integ = integration()
    const r = await run(
      { tasks: [task('t1', 'a'), task('t2', 'b', ['t1'])], overallCriteria: ['notes/t2.txt がある', 'テストが通る', '印が無い'] },
      {
        integ: integ.runner,
        checkpoints: box,
        fakeRespond: (job) => {
          if (job.taskId === 't1') {
            box.send({ taskId: 't2', action: 'amend_hold', ids: ['t2'], on: true })
            setTimeout(() => box.send({ taskId: 't2', action: 'amend', tasks: [{ id: 't2', instruction: 'notes/niban.txt に書く' }] }), 60)
          }
          return {}
        },
      },
    )
    expect(r.outcome).toBe('completed')
    expect(r.fake.jobs.find((j) => j.taskId === 't2')?.prompt).toContain('notes/niban.txt に書く')
    const judged = r.api.requests.find((q) => sys(q).includes('全部の作業を合わせた結果'))!
    expect(user(judged)).toContain('# 実行の途中で、人が変えたこと')
    expect(user(judged)).toContain('t2（計画の書き直し。人が承認）：notes/niban.txt に書く')
  })

  it('前に止まった直す作業（許可への判断が当たった・中断から続ける）は、新しく作らずに、先に終わらせる', async () => {
    const integ = integration()
    const plan: Plan = { tasks: [task('t1', 'a'), { ...task('fix1', 'a'), fix: { kind: 'repair' } }], overallCriteria: OVERALL }
    const agent = (key: string) => ({ kind: 'claude' as const, key, branch: `maic/r1/${key}`, files: ['game.js'], additions: 1, deletions: 0, summary: 'ok' })
    const board: TaskState[] = [
      { taskId: 't1', status: 'done', attempts: 1, rejects: 0, agent: agent('t1'), deliverable: 'できた' },
      { taskId: 'fix1', status: 'rejected', attempts: 1, rejects: 0, agent: agent('t2'), deliverable: '途中まで', reason: '許しました。続けてください。' },
    ]
    const r = await run(plan, { integ: integ.runner, board })
    expect(r.outcome).toBe('completed')
    expect(integ.calls.map((c) => c.op)).toEqual(['mergeFix', 'build', 'check'])
    expect(r.fake.jobs.map((j) => j.taskId)).toEqual(['t2'])
    expect(r.plan?.tasks.filter((t) => t.fix).map((t) => t.id)).toEqual(['fix1'])
    expect(r.finishing).toMatchObject({ status: 'done', rounds: 0, fixes: ['fix1'] })
  })

  it('判断が来ないまま、ほかに動く作業が無くなったら、判断待ちで終わる。あとで判断を当てて、続きから動かせる', async () => {
    const plan: Plan = { tasks: [task('t1', 'w', [], { checkpoint: true }), task('t2', 'a', ['t1'])] }
    const first = await run(plan)
    expect(first.outcome).toBe('needs_decision')
    expect(first.board.find((s) => s.taskId === 't1')?.checkpoint).toBe('waiting')
    expect(first.fake.jobs).toHaveLength(0)
    const next = applyCheckpoint(plan, first.board, { taskId: 't1', action: 'replan', tasks: [{ id: 't2', instruction: '色を青にして実装する' }] })
    expect(next.plan.tasks[1].instruction).toBe('色を青にして実装する')
    const second = await run(next.plan, { board: next.board })
    expect(second.outcome).toBe('completed')
    expect(second.fake.jobs[0].prompt).toContain('色を青にして実装する')
  })

  it('始まっている作業や、終わった作業の指示は、変えない', () => {
    const plan: Plan = { tasks: [task('t1', 'w', [], { checkpoint: true }), task('t2', 'a')] }
    const board: TaskState[] = [
      { taskId: 't1', status: 'done', attempts: 1, rejects: 0, checkpoint: 'waiting' },
      { taskId: 't2', status: 'working', attempts: 1, rejects: 0 },
    ]
    const next = applyCheckpoint(plan, board, { taskId: 't1', action: 'replan', tasks: [{ id: 't2', instruction: '別のこと' }] })
    expect(next.plan.tasks[1].instruction).toBe('t2 を実装する')
    expect(next.board[0].checkpoint).toBe('passed')
  })
})

describe('作業ノート', () => {
  it('作業者には「決めたこと」だけが渡る。エージェントには、読むだけの写しとしても置く', async () => {
    const note: WorkNote = { decisions: '- 画像は images/ に置く', progress: '- 1回目：途中', artifacts: '- r1-t1：images/back.png' }
    const r = await run({ tasks: [task('t1', 'w'), task('t2', 'a')] }, { note })
    const worker = r.api.requests.find((q) => sys(q).includes('作業者「絵係」'))!
    expect(user(worker)).toContain('画像は images/ に置く')
    expect(user(worker)).not.toContain('1回目：途中')
    expect(r.fake.jobs[0].notes).toBe('- 画像は images/ に置く')
    expect(r.fake.jobs[0].prompt).not.toContain('1回目：途中')
  })

  it('実行の終わりに、マネージャーが書き直す（報告の前）。人が書いた行は、消えても足し戻す', async () => {
    const before = humanEdit(emptyNote(), 'decisions', '- 文字は大きく')
    const r = await run({ tasks: [task('t1', 'w')] }, { note: before })
    const order = r.api.requests.map((q) => (sys(q).includes('作業ノート') ? 'note' : sys(q).includes('最終報告') ? 'report' : '')).filter(Boolean)
    expect(order).toEqual(['note', 'report'])
    const asked = r.api.requests.find((q) => sys(q).includes('作業ノート'))!
    expect(user(asked)).toContain('【人】- 文字は大きく')
    expect(user(asked)).toContain('裏面は青')
    expect(r.notes[0].decisions.split('\n')).toEqual(['- 文字は大きく', '- 画像は images/ に置く'])
  })

  it('前の実行の成果物は、計画で名前を選んだ作業者にだけ、参考として渡す', async () => {
    const r = await run({ tasks: [task('t1', 'w', [], { previous: ['r1-t1'] }), task('t2', 'a')] }, { previous: [{ name: 'r1-t1', deliverable: '前の画像：images/back.png' }] })
    const worker = r.api.requests.find((q) => sys(q).includes('作業者「絵係」'))!
    expect(user(worker)).toContain('前の実行の成果物（参考）')
    expect(r.fake.jobs[0].prompt).not.toContain('前の画像')
  })

  it('報告の「ノートに足すこと」を読む', () => {
    expect(noteAdditions('本文\n\n## ノートに足すこと\n- 裏面は青\n- なし\n\n## ほか\n- x')).toEqual(['裏面は青'])
    expect(noteAdditions('## ノートに足すこと\nなし')).toEqual([])
  })

  it('マネージャーの書き直しに、人の行が無ければ、頭に足し戻す', () => {
    const before = humanEdit({ decisions: '- a', progress: '', artifacts: '' }, 'decisions', '- a\n- 人の決め')
    const merged = mergeManagerNote(before, { decisions: '- b', progress: '- p', artifacts: '' })
    expect(merged.decisions).toBe('- 人の決め\n- b')
    expect(merged.updatedBy).toBe('manager')
  })

  it('人が自分で「【人】」を付けて書いた行も、2つにならない（マネージャーが印を外して返しても、人の書いたとおりに戻す）', () => {
    const before = humanEdit({ decisions: '- a', progress: '', artifacts: '' }, 'decisions', '- a\n【人】色は暗いまま')
    // マネージャーには「【人】【人】色は暗いまま」と見え、アプリは返ってきた文から「【人】」を外す
    const merged = mergeManagerNote(before, { decisions: '色は暗いまま\n- a\n色は暗いまま', progress: '', artifacts: '' })
    expect(merged.decisions).toBe('【人】色は暗いまま\n- a')
    // すでに2つになっていたノート（人の行と、印の無い同じ行）も、次の書き直しで1つに戻る
    const again = mergeManagerNote(merged, { decisions: '- a\n色は暗いまま', progress: '', artifacts: '' })
    expect(again.decisions).toBe('- a\n【人】色は暗いまま')
  })
})

describe('計画の全体の条件', () => {
  const workers = [w]
  const json = (overall?: string[]) => JSON.stringify({ tasks: [{ id: 't1', seat: '絵係', instruction: 'x', doneCriteria: ['a', 'b', 'c'], dependsOn: [], imageFiles: ['images/a.png', '../bad.png'], checkpoint: true }], ...(overall ? { overallCriteria: overall } : {}) })
  it('3〜5個を読む。6個以上は先の5個。1〜2個は、出し直させる。無ければ、そのまま通す（人が足せる）', () => {
    const ok = parsePlan(json(['1', '2', '3']), workers, [], { overall: true })
    expect(ok.ok && ok.plan.overallCriteria).toEqual(['1', '2', '3'])
    expect(ok.ok && ok.plan.tasks[0].checkpoint).toBe(true)
    // 置く場所の形が正しくないものは、捨てる
    expect(ok.ok && ok.plan.tasks[0].imageFiles).toEqual(['images/a.png'])
    const many = parsePlan(json(['1', '2', '3', '4', '5', '6']), workers, [], { overall: true })
    expect(many.ok && many.plan.overallCriteria).toHaveLength(5)
    expect(parsePlan(json(['1']), workers, [], { overall: true })).toMatchObject({ ok: false, error: { code: 'bad_overall' } })
    expect(parsePlan(json(), workers, [], { overall: true }).ok).toBe(true)
  })
})
