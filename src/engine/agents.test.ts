import { describe, expect, it } from 'vitest'
import {
  agentDeliverable,
  createAgentParser,
  createFakeAgentRunner,
  diffExcerpt,
  fence,
  vendorOfSeat,
  type AgentJob,
  type AgentRunner,
  type AgentRunResult,
  type FakeAgentOptions,
} from './agents'
import { countCrossReviews, countManagerCalls, crossReviewOn, executePlan, hasPendingRecovery, managerSetup, pickReviewer, recoverTask, type TaskState } from './manager'
import { createMockProvider, type MockReply } from './mock'
import type { Plan } from './plan'
import { DEFAULT_MODE, LIMITS, validateRun } from './presets'
import { isStreamCut, isTransientError, RunContext, runSteps, STREAM_CUT, type RunContextOptions } from './runner'
import { idGen, seat, userEntry } from './testUtil'
import { agentRejectCue } from './prompts'
import type { ChatRequest, ModeConfig, ReviewerChoice, Seat } from './types'

// コーディングエージェントを、マネージャー型の作業者として動かす。本物のエージェントは呼ばず、疑似エージェントを使う。

const agentSeat = (id: string, name: string, kind: string, role?: string): Seat => ({ id, name, providerId: 'agent', modelId: kind, role })

const m = seat('m', 'マネージャー')
const a = agentSeat('a', '実装係', 'claude', '小さく確実に変更してください。')
const b = agentSeat('b', '実装係2', 'codex')
const w = seat('w', '設計係')
const r = seat('r', 'レビュー係')

const cfg = (over: Partial<ModeConfig> = {}): ModeConfig => ({ ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm', ...over })
const task = (id: string, seatId: string, dependsOn: string[] = []) => ({ id, seatId, instruction: `${id} を実装する`, doneCriteria: 'テストが通る', dependsOn })

const PASS = '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"},{"index":4,"met":true,"evidence":"ok"},{"index":5,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
const sys = (req: ChatRequest): string => req.messages[0].content
const isReview = (req: ChatRequest): boolean => sys(req).includes('"criteria"')
const isCross = (req: ChatRequest): boolean => sys(req).includes('"findings"')
const isReport = (req: ChatRequest): boolean => sys(req).includes('最終報告')

/** マネージャー（確認・最終報告）と、レビュー係と、API の作業者の返事を決めるモック */
const api = (over: { review?: (req: ChatRequest, n: number) => MockReply | string; cross?: MockReply | string } = {}) => {
  let reviews = 0
  return createMockProvider({
    delayMs: 1,
    respond: (req) => {
      if (isCross(req)) return over.cross ?? '{"findings":[{"file":"t1.txt","note":"空のファイルの扱いが抜けています"}],"summary":"大きな問題はありません"}'
      if (isReview(req)) return (over.review ?? (() => PASS))(req, ++reviews)
      if (isReport(req)) return '最終報告です'
      return { text: '設計の成果物', costUsd: 0.002 }
    },
  })
}

const run = async (
  plan: Plan,
  options: { seats?: Seat[]; config?: ModeConfig; fake?: FakeAgentOptions; runner?: AgentRunner; api?: ReturnType<typeof api>; over?: Partial<RunContextOptions>; board?: TaskState[] } = {},
) => {
  const fake = createFakeAgentRunner(options.fake)
  const provider = options.api ?? api()
  const boards: TaskState[][] = []
  const ctx = new RunContext({
    runId: 'r1',
    seats: options.seats ?? [m, a, b, w, r],
    transcript: [userEntry('検索の機能を足して')],
    resolveProvider: () => provider,
    budgetUsd: 10,
    newId: idGen(),
    agents: options.runner ?? fake,
    ...options.over,
  })
  const result = await executePlan(ctx, { plan, config: options.config ?? cfg(), request: '検索の機能を足して', board: options.board, onBoard: (bd) => boards.push(bd) })
  return { ...result, ctx, fake, provider, boards }
}

describe('エージェントの出力の読み方', () => {
  it('Claude Code：セッションID・発言・道具の呼び出し・結果（費用つき）を読む', () => {
    const p = createAgentParser('claude')
    expect(p.push('{"type":"system","subtype":"init","session_id":"s-1"}')).toEqual([])
    expect(
      p.push('{"type":"assistant","message":{"content":[{"type":"text","text":"直します"},{"type":"tool_use","name":"Edit","input":{"file_path":"src/a.ts"}},{"type":"tool_use","name":"Bash","input":{"command":"npm test"}}]}}'),
    ).toEqual([
      { type: 'text', text: '直します' },
      { type: 'activity', text: '編集：src/a.ts' },
      { type: 'file', path: 'src/a.ts' },
      { type: 'activity', text: 'コマンド：npm test' },
    ])
    p.push(
      '{"type":"result","subtype":"success","is_error":false,"result":"直しました","session_id":"s-1","total_cost_usd":0.12,"usage":{"input_tokens":10,"cache_read_input_tokens":90,"output_tokens":20},"permission_denials":[{"tool_name":"Bash","tool_input":{"command":"curl example.com"}}]}',
    )
    expect(p.summary()).toEqual({ sessionId: 's-1', text: '直しました', ok: true, costUsd: 0.12, usage: { promptTokens: 100, completionTokens: 20, cacheReadTokens: 90 }, denied: ['Bash curl example.com'] })
    // 月額の契約（claude.ai のログイン）か、API キー（Console のログインも）かは、始めの知らせの apiKeySource で見分ける
    const plan = createAgentParser('claude')
    plan.push('{"type":"system","subtype":"init","session_id":"s-2","apiKeySource":"none"}')
    expect(plan.summary().subscription).toBe(true)
    const keyed = createAgentParser('claude')
    keyed.push('{"type":"system","subtype":"init","session_id":"s-3","apiKeySource":"ANTHROPIC_API_KEY"}')
    expect(keyed.summary().subscription).toBe(false)
    // 失敗は is_error で見分ける
    const failed = createAgentParser('claude')
    failed.push('{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}')
    expect(failed.summary()).toMatchObject({ ok: false, error: 'Not logged in · Please run /login' })
  })

  it('Codex CLI：スレッドID・発言・コマンド・書き換えたファイル・トークン数を読む（費用は知らせない）', () => {
    const p = createAgentParser('codex')
    p.push('{"type":"thread.started","thread_id":"th-1"}')
    expect(p.push('{"type":"item.started","item":{"type":"command_execution","command":"cargo test"}}')).toEqual([{ type: 'activity', text: 'コマンド：cargo test' }])
    expect(p.push('{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"src/lib.rs","kind":"update"}]}}')).toEqual([
      { type: 'activity', text: '編集：src/lib.rs' },
      { type: 'file', path: 'src/lib.rs' },
    ])
    expect(p.push('{"type":"item.completed","item":{"type":"agent_message","text":"終わりました"}}')).toEqual([{ type: 'text', text: '終わりました' }])
    p.push('{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":7}}')
    expect(p.summary()).toEqual({ sessionId: 'th-1', text: '終わりました', ok: true, usage: { promptTokens: 50, completionTokens: 7 }, denied: [] })
    const failed = createAgentParser('codex')
    failed.push('{"type":"turn.failed","error":{"message":"stream disconnected"}}')
    expect(failed.summary()).toMatchObject({ ok: false, error: 'stream disconnected' })
  })

  it('Gemini CLI：セッションID・発言（断片も）・道具の呼び出し・結果を読む', () => {
    const p = createAgentParser('gemini')
    p.push('{"type":"init","session_id":"g-1"}')
    expect(p.push('{"type":"tool_use","tool_name":"write_file","parameters":{"file_path":"a.md"}}')).toEqual([
      { type: 'activity', text: '書き込み：a.md' },
      { type: 'file', path: 'a.md' },
    ])
    p.push('{"type":"message","role":"assistant","content":"できま","delta":true}')
    p.push('{"type":"message","role":"assistant","content":"した","delta":true}')
    p.push('{"type":"result","status":"success","stats":{"input_tokens":5,"output_tokens":3}}')
    expect(p.summary()).toMatchObject({ sessionId: 'g-1', ok: true, usage: { promptTokens: 5, completionTokens: 3 } })
    expect(p.summary().text).toContain('できました')
  })

  it('Antigravity CLI：会話のID・発言（断片）・道具の呼び出し・結果・断られた操作を読む', () => {
    const p = createAgentParser('antigravity')
    expect(p.push('{"event":"init","cwd":"/w","tools":[],"permission_mode":"request-review"}')).toEqual([])
    // 道具の呼び出しは、始まりと終わりの2回届く。画面に出すのは1回だけ
    const tool = '{"event":"step_update","conversation_id":"c-1","step_index":1,"step_type":"tool","state":"ACTIVE","tool_name":"write_file","tool_info":{"name":"write_file","parameters":{"path":"src/a.ts"}}}'
    expect(p.push(tool)).toEqual([
      { type: 'activity', text: '書き込み：src/a.ts' },
      { type: 'file', path: 'src/a.ts' },
    ])
    expect(p.push(tool.replace('ACTIVE', 'DONE'))).toEqual([])
    expect(p.push('{"event":"step_update","conversation_id":"c-1","step_index":2,"step_type":"agent_response","text_delta":"でき"}')).toEqual([{ type: 'text', text: 'でき' }])
    p.push('{"event":"step_update","conversation_id":"c-1","step_index":2,"step_type":"agent_response","text_delta":"ました"}')
    expect(p.summary()).toMatchObject({ sessionId: 'c-1', text: 'できました' })
    expect(p.summary().ok).toBeUndefined()
    p.push('{"event":"result","conversation_id":"c-1","status":"SUCCESS","response":"全部できました","num_turns":3,"usage":{"input_tokens":10,"output_tokens":4,"thinking_tokens":2},"denied_actions":["command(curl)"]}')
    // 費用は、知らせてこない（トークンの数だけ）
    expect(p.summary()).toEqual({ sessionId: 'c-1', text: '全部できました', ok: true, usage: { promptTokens: 10, completionTokens: 6 }, denied: ['command(curl)'] })

    // 実物（agy 1.5.10）の形：中身が、種類と同じ名前の中に入っている。断られたコマンドは、道具の呼び出しのところで読む
    const real = createAgentParser('antigravity')
    real.push('{"event":"init","conversation_id":"c-9","init":{"cwd":"C:\w","tools":["list_dir"],"permission_mode":"request-review"}}')
    expect(real.push('{"event":"step_update","step_update":{"conversation_id":"c-9","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"write_to_file","tool_info":{"name":"write_to_file","parameters":{"TargetFile":"calc.js"}}}}')).toEqual([
      { type: 'activity', text: '書き込み：calc.js' },
      { type: 'file', path: 'calc.js' },
    ])
    real.push('{"event":"step_update","step_update":{"conversation_id":"c-9","step_index":3,"state":"ERROR","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"dir"},"error":{"type":"TOOL_ERROR","message":"permission check failed for command \\"dir\\": user denied permission to run command"}}}}')
    real.push('{"event":"result","result":{"conversation_id":"c-9","status":"SUCCESS","response":"","num_turns":1,"usage":{"input_tokens":10445,"output_tokens":212,"thinking_tokens":177},"denied_actions":[{"action":"command","display_name":"Bash"}]}}')
    expect(real.summary()).toEqual({ sessionId: 'c-9', text: '', ok: true, usage: { promptTokens: 10445, completionTokens: 389 }, denied: ['run_command dir'] })
    expect(real.tokens()).toMatchObject({ models: [{ inputTokens: 10445, outputTokens: 389, reasoningTokens: 177 }] })
    // 道具のところで覚えたものが無ければ、結果の一覧から読む
    const onlyResult = createAgentParser('antigravity')
    onlyResult.push('{"event":"result","result":{"status":"SUCCESS","denied_actions":[{"action":"command","display_name":"Bash"}]}}')
    expect(onlyResult.summary().denied).toEqual(['Bash command'])

    const failed = createAgentParser('antigravity')
    failed.push('{"event":"result","status":"ERROR","error":{"message":"authentication required"},"finished_reason":"error"}')
    expect(failed.summary()).toMatchObject({ ok: false, error: 'authentication required' })
    const timedOut = createAgentParser('antigravity')
    timedOut.push('{"event":"result","status":"INTERRUPTED","finished_reason":"print_timeout"}')
    expect(timedOut.summary()).toMatchObject({ ok: false, error: 'print_timeout' })
  })

  it('JSON でない行や、知らない種類の行は、読み飛ばす', () => {
    const p = createAgentParser('claude')
    for (const line of ['', 'plain text', '{broken', '[1,2]', '{"type":"something_new","x":1}', 'null']) expect(p.push(line)).toEqual([])
    expect(p.summary()).toEqual({ text: '', denied: [] })
  })
})

describe('エージェントの成果物', () => {
  const result: AgentRunResult = {
    process: { exitCode: 0, timedOut: false, stopped: false, stderr: '' },
    branch: 'maic/r1/t1',
    diff: { diff: 'diff --git a/a.ts b/a.ts\n+x\n', truncated: false, files: ['a.ts'], additions: 1, deletions: 0 },
    test: { command: 'npm test', passed: false, exitCode: 1, timedOut: false, output: '1 failed' },
  }

  it('要約・変わったファイル・テストの結果をまとめる（差分そのものは入れない）', () => {
    const text = agentDeliverable({ text: '直しました', denied: ['Bash curl x'] }, result)
    expect(text).toContain('## エージェントの報告\n直しました')
    expect(text).toContain('## 変わったファイル（1件、+1 −0）\n- a.ts')
    expect(text).toContain('## テストの結果\n不合格（コマンド：npm test）')
    expect(text).toContain('## 許可されずに、断られた操作\n- Bash curl x')
    expect(text).not.toContain('diff --git')
    expect(agentDeliverable({ text: '', denied: [] }, { ...result, test: null, diff: { ...result.diff, files: [] } })).toContain('テストは、動かしていません')
  })

  it('作業者の出力に作業場所の秘密の名前が出ていたら、秘密はアプリのテストでだけ使えることを、マネージャーに伝える', () => {
    const note = '作業者の出力に、この作業場所の秘密の名前（API_KEY）が出ていました。'
    const access = { network: false, mcp: [], calls: [], refused: 0, secretsNote: note }
    expect(agentDeliverable({ text: '', denied: [] }, { ...result, access })).toContain(`## この作業場所の秘密\n${note}`)
    expect(agentDeliverable({ text: '', denied: [] }, result)).not.toContain('この作業場所の秘密')
  })

  it('確認に渡す差分は、上限まで。切ったときは、切ったことを書く', () => {
    expect(diffExcerpt(result.diff)).toBe('## 差分\n```diff\ndiff --git a/a.ts b/a.ts\n+x\n\n```')
    const big = diffExcerpt({ ...result.diff, diff: '+line\n'.repeat(100) }, 60)
    expect(big).toContain('先頭の 60 文字だけ')
    expect(big.length).toBeLessThan(200)
    expect(diffExcerpt({ ...result.diff, diff: '' })).toContain('差分は、ありません')
  })

  it('差分の中の ``` は、そのまま渡す（外の囲みを長くする）。前は \'\'\' に変えていて、正しい作業を差し戻していた', () => {
    const readme = 'diff --git a/README.md b/README.md\n+```js\n+add(2, 3)\n+```\n'
    const out = diffExcerpt({ ...result.diff, diff: readme })
    expect(out).toContain('+```js\n+add(2, 3)\n+```')
    expect(out).not.toContain("'''")
    expect(out.startsWith('## 差分\n````diff\n')).toBe(true)
    expect(out.endsWith('\n````')).toBe(true)
    expect(fence('a ````` b')).toBe('``````\na ````` b\n``````')
    expect(fence('plain')).toBe('```\nplain\n```')
  })
})

describe('エージェントを作業者に', () => {
  it('エージェントは、指示書を受け取って作業用のコピーで作業し、マネージャーは、成果物・差分・テストの結果を見て確認する', async () => {
    const { outcome, board, fake, provider, ctx } = await run({ tasks: [task('t1', 'a')] }, { fake: { respond: () => ({ text: '検索を足しました', testPassed: true, costUsd: 0.03 }) } })
    expect(outcome).toBe('completed')
    // 頼むのは「どの作業を、どのエージェントで、どんな指示で」だけ（コマンド行は無い）
    expect(Object.keys(fake.jobs[0]).sort()).toEqual(['agent', 'budgetUsd', 'dependsOn', 'maxTurns', 'prompt', 'runId', 'taskId', 'timeLimitSec'])
    expect(fake.jobs[0]).toMatchObject({ runId: 'r1', taskId: 't1', agent: 'claude', dependsOn: [], timeLimitSec: 1200, maxTurns: 40 })
    expect(fake.jobs[0].prompt).toContain('# 指示書\nt1 を実装する')
    expect(fake.jobs[0].prompt).toContain('# あなたの役割\n小さく確実に変更してください。')
    expect(fake.jobs[0].prompt).toContain('git の commit・push・ブランチの切り替えは、しないでください')
    expect(fake.jobs[0].prompt).not.toContain('検索の機能を足して')
    expect(board[0]).toMatchObject({
      status: 'done',
      attempts: 1,
      agent: { kind: 'claude', key: 't1', sessionId: 'fake-session-1', branch: 'maic/r1/t1', files: ['t1.txt'], additions: 1, summary: '検索を足しました', test: { command: 'npm test', passed: true } },
    })
    expect(board[0].activity).toBeUndefined()
    expect(board[0].deliverable).toContain('## エージェントの報告\n検索を足しました')
    expect(board[0].deliverable).toContain('## テストの結果\n合格（コマンド：npm test）')
    // マネージャーの確認には、差分の一部も渡る
    const review = provider.requests.find(isReview)!
    expect(review.messages[1].content).toContain('## 完成の条件（番号で答える）\n1. テストが通る')
    expect(review.messages[1].content).toContain('## 差分\n```diff\ndiff --git a/t1.txt b/t1.txt')
    // 記録には、成果物のまとめと、ブランチ・変更の量が残る。費用は予算に数える
    const entry = ctx.transcript.find((e) => e.kind === 'task')!
    expect(entry).toMatchObject({ status: 'done', providerId: 'agent', modelId: 'claude', costUsd: 0.03, agent: { branch: 'maic/r1/t1', files: ['t1.txt'], testPassed: true } })
    expect(ctx.spentUsd).toBeCloseTo(0.03)
  })

  it('作業中は、いまやっていることと、触ったファイルが作業ボードに出る', async () => {
    const { boards } = await run({ tasks: [task('t1', 'a')] }, { fake: { respond: () => ({ files: { 'src/search.ts': 'x\n', 'src/search.test.ts': 'y\n' } }) } })
    const working = boards.map((bd) => bd[0]).filter((s) => s.status === 'working' && s.touched?.length)
    expect(working[working.length - 1]).toMatchObject({ activity: '書き込み：src/search.test.ts', touched: ['src/search.ts', 'src/search.test.ts'] })
    // 続きのための ID は、分かった時点で控える（途中で止まっても、続きを頼めるように）
    expect(working[0].agent?.sessionId).toBe('fake-session-1')
  })

  it('依存のある作業は、先の作業のブランチから続ける。作業の名前は、計画の中の順番で決める', async () => {
    const plan = { tasks: [task('検索 API', 'a'), task('設計', 'w'), task('画面', 'b', ['検索 API', '設計'])] }
    const { outcome, fake } = await run(plan)
    expect(outcome).toBe('completed')
    expect(fake.jobs.map((j) => [j.taskId, j.agent, j.dependsOn])).toEqual([
      ['t1', 'claude', []],
      // API の作業者の成果物（設計）は、ブランチが無いので、指示の文章で渡す
      ['t3', 'codex', ['t1']],
    ])
    expect(fake.jobs[1].prompt).toContain('# 先行タスクの成果物')
    expect(fake.jobs[1].prompt).toContain('## 設計\n設計の成果物')
    // Codex CLI は、費用を知らせないので、残りの予算も伝えない
    expect(fake.jobs[1].budgetUsd).toBeUndefined()
    expect(fake.jobs[0].budgetUsd).toBe(10)
  })

  it('依存のない作業は同時に動かす。同時に動かす数は、設定の上限まで', async () => {
    const plan = { tasks: [task('t1', 'a'), task('t2', 'b'), task('t3', 'a')] }
    const two = await run(plan, { config: cfg({ parallel: true }), fake: { delayMs: 5 }, over: { agentLimits: { concurrency: 2 } } })
    expect(two.outcome).toBe('completed')
    expect(two.fake.maxConcurrent).toBe(2)
    const one = await run(plan, { config: cfg({ parallel: true }), fake: { delayMs: 5 }, over: { agentLimits: { concurrency: 1, timeLimitSec: 60, maxTurns: 5 } } })
    expect(one.fake.maxConcurrent).toBe(1)
    expect(one.fake.jobs[0]).toMatchObject({ timeLimitSec: 60, maxTurns: 5 })
    expect(one.board.map((s) => s.status)).toEqual(['done', 'done', 'done'])
  })

  it('差し戻しは、同じエージェントに、続きとして頼む（同じ作業用のコピーで）', async () => {
    const provider = api({ review: (_req, n) => (n === 1 ? '{"pass": false, "reason": "テストが足りない"}' : PASS) })
    const { outcome, board, fake } = await run({ tasks: [task('t1', 'a')] }, { api: provider })
    expect(outcome).toBe('completed')
    expect(board[0]).toMatchObject({ status: 'done', attempts: 2, rejects: 1 })
    expect(fake.jobs).toHaveLength(2)
    expect(fake.jobs[1]).toMatchObject({ taskId: 't1', resume: 'fake-session-1' })
    expect(fake.jobs[1].prompt).toBe(agentRejectCue('テストが足りない'))
    expect(fake.jobs[1].prompt).toContain('テストが足りない')
    expect(fake.jobs[1].prompt).toContain('根拠')
  })

  it('続きにできないとき（続きのための ID が無い・続きの呼び出しが失敗した）は、理由を添えて、新しく頼む', async () => {
    const provider = (): ReturnType<typeof api> => api({ review: (_req, n) => (n === 1 ? '{"pass": false, "reason": "直して"}' : PASS) })
    // (1) 続きのための ID が分からなかった
    const inner = createFakeAgentRunner()
    const noSession: AgentRunner = { run: (job, onLine) => inner.run(job, (line) => (line.includes('thread.started') ? undefined : onLine(line))), stop: (id) => inner.stop(id) }
    const first = await run({ tasks: [task('t1', 'b')] }, { api: provider(), runner: noSession })
    expect(first.outcome).toBe('completed')
    expect(inner.jobs[1].resume).toBeUndefined()
    expect(inner.jobs[1].prompt).toContain('# 指示書\nt1 を実装する')
    expect(inner.jobs[1].prompt).toContain('# 差し戻し（新しく頼み直しています）')
    expect(inner.jobs[1].prompt).toContain('続きのための記録が無い')
    // (2) 続きの呼び出しが失敗した
    const second = await run({ tasks: [task('t1', 'a')] }, { api: provider(), fake: { respond: (job) => (job.resume ? { fail: 'No conversation found with session ID' } : {}) } })
    expect(second.outcome).toBe('completed')
    expect(second.fake.jobs.map((j) => !!j.resume)).toEqual([false, true, false])
    expect(second.fake.jobs[2].prompt).toContain('agent_failed: No conversation found with session ID')
    expect(second.ctx.transcript.filter((e) => e.kind === 'task').map((e) => [e.stepId, e.status])).toEqual([
      ['task-t1-1', 'done'],
      ['task-t1-2', 'error'],
      ['task-t1-2-fresh', 'done'],
    ])
  })

  it('「別の会社のレビュー」：作業者と違う会社のモデルの席が差分を見直し、指摘はマネージャーの確認に渡る', async () => {
    const config = cfg({ reviewerSeatId: 'r' })
    // レビューの席は、作業者にはならない
    expect(managerSetup(config, [m, a, r])).toMatchObject({ manager: m, workers: [a], reviewer: r })
    const plan = { tasks: [task('t1', 'a'), task('t2', 'w')] }
    expect(countCrossReviews(plan, config, [m, a, w, r])).toBe(1)
    expect(countManagerCalls(plan, 2, 1)).toEqual({ min: 6, max: 22 })
    const { outcome, board, provider, ctx } = await run(plan, { config })
    expect(outcome).toBe('completed')
    const cross = provider.requests.filter(isCross)
    // レビューするのは、エージェントの作業だけ
    expect(cross).toHaveLength(1)
    expect(cross[0].messages[1].content).toContain('## 差分\n```diff')
    expect(cross[0].messages[1].content).toContain('## 完成の条件\nテストが通る')
    expect(board[0].agent).toMatchObject({ reviewerName: 'レビュー係', findings: ['t1.txt：空のファイルの扱いが抜けています'], reviewSummary: '大きな問題はありません' })
    expect(board[1].agent).toBeUndefined()
    const review = provider.requests.filter(isReview)[0]
    expect(review.messages[1].content).toContain('## 別の会社のレビュー（レビュー係）の指摘\n- t1.txt：空のファイルの扱いが抜けています')
    expect(ctx.transcript.find((e) => e.stepId === 'xreview-t1-1')).toMatchObject({ kind: 'review', seatId: 'r', taskId: 't1' })
  })

  it('レビューの返事を読み取れなかったときは、文面をそのまま1つの指摘として扱う。レビューが失敗したら、その作業は中止する', async () => {
    const config = cfg({ reviewerSeatId: 'r' })
    const raw = await run({ tasks: [task('t1', 'a')] }, { config, api: api({ cross: 'ここが気になります' }) })
    expect(raw.board[0].agent?.findings).toEqual(['ここが気になります'])
    const failed = await run({ tasks: [task('t1', 'a')] }, { config, api: api({ cross: { text: '', error: 'HTTP 400: bad request' } }) })
    expect(failed.board[0]).toMatchObject({ status: 'aborted', abortReason: 'error', error: 'HTTP 400: bad request' })
    expect(failed.outcome).toBe('failed')
  })

  it('席の決まり：エージェントは、マネージャー型の作業者にだけなれる。レビューの席が作業者と同じ会社でも、止めない（その作業だけ、自動で選ぶ）', () => {
    expect(validateRun({ ...DEFAULT_MODE }, [seat('x'), a])).toBe('agent_needs_manager')
    expect(validateRun(cfg({ managerSeatId: 'a' }), [m, a])).toBe('agent_cannot_manage')
    expect(validateRun(cfg({ managerSeatId: null }), [a, m])).toBe('agent_cannot_manage')
    expect(validateRun(cfg(), [m, a])).toBeNull()
    const reviewer = (providerId: string, modelId: string): Seat => ({ id: 'r', name: 'レビュー係', providerId, modelId })
    expect(validateRun(cfg({ reviewerSeatId: 'r' }), [m, a, reviewer('anthropic', 'claude-x')])).toBeNull()
    expect(validateRun(cfg({ reviewerSeatId: 'r' }), [m, a, b, reviewer('openai', 'gpt-x')])).toBeNull()
    expect(vendorOfSeat(a)).toBe('anthropic')
    expect(vendorOfSeat(reviewer('openrouter', 'google/gemini-x'))).toBe('google')
    // エージェントの席は、レビューの席にはならない
    expect(managerSetup(cfg({ reviewerSeatId: "b" }), [m, a, b])?.reviewer).toBeUndefined()
  })

  const choices: ReviewerChoice[] = [
    { providerId: 'openai', modelId: 'gpt-x', vendor: 'openai' },
    { providerId: 'google', modelId: 'gemini-x', vendor: 'google' },
    { providerId: 'anthropic', modelId: 'claude-x', vendor: 'anthropic' },
  ]

  it('レビューの席を、作業ごとに選ぶ：決めた席が別の会社ならその席。同じ会社なら、会社の輪で次の会社。選べなければ、レビューなし', () => {
    const name = (pick: ReturnType<typeof pickReviewer>): string | undefined => (pick && 'seat' in pick ? pick.seat.name : undefined)
    // 自動：Claude Code は OpenAI、Codex は Google、agy は Anthropic
    const auto = cfg({ autoReview: true })
    expect(name(pickReviewer(auto, undefined, choices, 'claude'))).toBe('gpt-x')
    expect(name(pickReviewer(auto, undefined, choices, 'codex'))).toBe('gemini-x')
    expect(name(pickReviewer(auto, undefined, choices, 'antigravity'))).toBe('claude-x')
    // 次の会社のキーが無ければ、残りの別の会社
    expect(name(pickReviewer(auto, undefined, choices.slice(1), 'claude'))).toBe('gemini-x')
    // 作った席は、その作業のためのもの（会話の席には無い）。接続先とモデルは、候補のもの
    expect(pickReviewer(auto, undefined, choices, 'claude')).toEqual({ seat: { id: 'review:openai:gpt-x', name: 'gpt-x', providerId: 'openai', modelId: 'gpt-x' } })
    // 別の会社が無い
    expect(pickReviewer(auto, undefined, [choices[2]], 'claude')).toEqual({ skipped: true })
    expect(pickReviewer(auto, undefined, [], 'codex')).toEqual({ skipped: true })
    // 決めた席：別の会社ならその席。同じ会社の作業だけ、自動で選ぶ（役割の指示は、引き継ぐ）
    const rGpt: Seat = { id: 'r', name: 'レビュー係', providerId: 'openai', modelId: 'gpt-r', role: '厳しく見る' }
    expect(name(pickReviewer(cfg({ reviewerSeatId: 'r' }), rGpt, choices, 'claude'))).toBe('レビュー係')
    expect(pickReviewer(cfg({ reviewerSeatId: 'r' }), rGpt, choices, 'codex')).toMatchObject({ seat: { name: 'gemini-x', role: '厳しく見る' } })
    // レビューをしない設定
    expect(pickReviewer(cfg(), undefined, choices, 'claude')).toBeNull()
    expect(crossReviewOn(cfg(), undefined)).toBe(false)
    expect(crossReviewOn(cfg({ autoReview: true }), undefined)).toBe(true)
  })

  it('自動のレビュー：作業ごとに、作業者と別の会社のモデルが見直し、どこが見たかを作業ボードに出す。選べない作業は「レビューなし」', async () => {
    const plan = { tasks: [task('t1', 'a'), task('t2', 'b'), task('t3', 'w')] }
    const config = cfg({ autoReview: true })
    expect(countCrossReviews(plan, config, [m, a, b, w])).toBe(2)
    const { outcome, board, provider, ctx } = await run(plan, { config, seats: [m, a, b, w], over: { reviewers: choices } })
    expect(outcome).toBe('completed')
    expect(board[0].agent).toMatchObject({ reviewerName: 'gpt-x' })
    expect(board[1].agent).toMatchObject({ reviewerName: 'gemini-x' })
    expect(board[2].agent).toBeUndefined()
    const cross = provider.requests.filter(isCross)
    expect(cross.map((req) => req.model).sort()).toEqual(['gemini-x', 'gpt-x'])
    expect(ctx.transcript.find((e) => e.stepId === 'xreview-t1-1')).toMatchObject({ kind: 'review', speakerName: 'gpt-x', providerId: 'openai', modelId: 'gpt-x' })
    // 候補に、Anthropic しかない：Claude Code の作業は、レビューなし。Codex の作業は、Anthropic が見る
    const only = await run(plan, { config, seats: [m, a, b, w], over: { reviewers: [choices[2]] } })
    expect(only.outcome).toBe('completed')
    expect(only.board[0].agent).toMatchObject({ reviewSkipped: true })
    expect(only.board[0].agent?.reviewerName).toBeUndefined()
    expect(only.board[1].agent).toMatchObject({ reviewerName: 'claude-x' })
    expect(only.provider.requests.filter(isCross)).toHaveLength(1)
  })

  it('同時に進める数は、上限を超えない。終わった作業の分だけ、次を始める（同じ作業を2回始めない）', async () => {
    const plan = { tasks: [task('t1', 'a'), task('t2', 'b'), task('t3', 'a'), task('t4', 'b'), task('t5', 'a', ['t1'])] }
    const res = await run(plan, { config: cfg({ parallel: true }), fake: { delayMs: 5 }, over: { agentLimits: { concurrency: 2 } } })
    expect(res.outcome).toBe('completed')
    expect(res.fake.maxConcurrent).toBe(2)
    expect(res.fake.jobs.map((j) => j.taskId).sort()).toEqual(['t1', 't2', 't3', 't4', 't5'])
    // 同時に進めない設定なら、1つずつ
    const serial = await run(plan, { config: cfg({ parallel: false }), fake: { delayMs: 5 }, over: { agentLimits: { concurrency: 3 } } })
    expect(serial.fake.maxConcurrent).toBe(1)
    expect(serial.board.map((s) => s.status)).toEqual(['done', 'done', 'done', 'done', 'done'])
  })
})

describe('エージェントの予算・停止・失敗', () => {
  it('Claude Code の続きの呼び出しが、セッションの合計を知らせるときは、差だけを予算に数える。合計が前より小さければ、そのまま数える', async () => {
    const reject = (): ReturnType<typeof api> => api({ review: (_req, n) => (n === 1 ? '{"pass": false, "reason": "直して"}' : PASS) })
    const costs = (res: Awaited<ReturnType<typeof run>>): (number | undefined)[] =>
      res.ctx.transcript.filter((e) => e.kind === 'task').map((e) => (e.costUsd === undefined ? undefined : Math.round(e.costUsd * 1000) / 1000))
    // 新しい版：1回目 0.03、続き（合計）0.05 → 0.03 と 0.02
    const total = await run({ tasks: [task('t1', 'a')] }, { api: reject(), fake: { respond: (job) => ({ costUsd: job.resume ? 0.05 : 0.03 }) } })
    expect(total.outcome).toBe('completed')
    expect(costs(total)).toEqual([0.03, 0.02])
    // 古い版：呼び出しごとの額（続きが 0.01）→ そのまま
    const each = await run({ tasks: [task('t1', 'a')] }, { api: reject(), fake: { respond: (job) => ({ costUsd: job.resume ? 0.01 : 0.03 }) } })
    expect(costs(each)).toEqual([0.03, 0.01])
  })

  it('予算の上限は、計画・作業・確認・レビュー・差し戻しの合計に効く。費用を知らせるエージェントの費用も数える', async () => {
    const provider = createMockProvider({
      delayMs: 1,
      respond: (req) => ({ text: isCross(req) ? '{"findings":[],"summary":""}' : isReview(req) ? (provider.requests.filter(isReview).length === 1 ? '{"pass": false, "reason": "直して"}' : PASS) : '最終報告です', costUsd: 0.01 }),
    })
    // 計画で 0.05 使ったあと：作業 0.1 ＋ レビュー 0.01 ＋ 確認 0.01 ＋ 差し戻しの作業 0.1（続きの呼び出しは、セッションの合計 0.2 を知らせる） ＋ レビュー 0.01 ＋ 確認 0.01 ＋ 報告 0.01
    const done = await run({ tasks: [task('t1', 'a')] }, { config: cfg({ reviewerSeatId: 'r' }), api: provider, fake: { respond: (job) => ({ costUsd: job.resume ? 0.2 : 0.1 }) }, over: { budgetUsd: 1, spentUsd: 0.05 } })
    expect(done.outcome).toBe('completed')
    expect(done.ctx.spentUsd).toBeCloseTo(0.05 + 0.1 + 0.01 + 0.01 + 0.1 + 0.01 + 0.01 + 0.01)
    // 残りの予算は、エージェントにも伝える（差し戻しのときは、減っている）
    expect(done.fake.jobs.map((j) => j.budgetUsd?.toFixed(2))).toEqual(['0.95', '0.83'])
    // 同じ流れを、上限 0.2 で：差し戻しの作業で上限を超え、そこで残りを止める
    const over = await run({ tasks: [task('t1', 'a'), task('t2', 'a')] }, { config: cfg({ reviewerSeatId: 'r' }), api: api({ review: () => '{"pass": false, "reason": "直して"}' }), fake: { respond: (job) => ({ costUsd: job.resume ? 0.3 : 0.15 }) }, over: { budgetUsd: 0.2 } })
    expect(over.outcome).toBe('budget_exceeded')
    expect(over.board.map((s) => [s.status, s.abortReason])).toEqual([
      ['aborted', 'budget_exceeded'],
      ['aborted', 'budget_exceeded'],
    ])
    expect(over.fake.jobs).toHaveLength(2)
    // 予算を超えたら、動いているエージェントも止める
    expect(over.fake.stopped).toEqual(['r1'])
  })

  it('月額の契約（ログイン）で動いたエージェントの費用は、予算に数えない（目安は、記録に残す）', async () => {
    const { outcome, ctx } = await run({ tasks: [task('t1', 'a'), task('t2', 'a')] }, { fake: { respond: () => ({ costUsd: 0.15, apiKeySource: 'none' }) }, over: { budgetUsd: 0.2 } })
    expect(outcome).toBe('completed')
    const work = ctx.transcript.filter((e) => e.kind === 'task')
    expect(work.map((e) => e.costUsd)).toEqual([0, 0])
    expect(work.every((e) => e.agentUsage?.subscription === true && e.agentUsage.costUsd === 0.15)).toBe(true)
    // API キーで動いたときは、いままでどおり数える
    const keyed = await run({ tasks: [task('t1', 'a'), task('t2', 'a')] }, { fake: { respond: () => ({ costUsd: 0.15, apiKeySource: 'ANTHROPIC_API_KEY' }) }, over: { budgetUsd: 0.2 } })
    expect(keyed.outcome).toBe('budget_exceeded')
  })

  it('費用を知らせないエージェントの費用は「不明」のまま（予算の判定には入らない）', async () => {
    const { ctx, outcome } = await run({ tasks: [task('t1', 'b')] }, { over: { budgetUsd: 0.001 } })
    expect(outcome).toBe('completed')
    expect(ctx.transcript.find((e) => e.kind === 'task')?.costUsd).toBeUndefined()
    expect(ctx.unpricedCalls).toBeGreaterThanOrEqual(1)
  })

  it('停止すると、動いているエージェントを止め、作業は中止になる', async () => {
    const ac = new AbortController()
    const pending = run({ tasks: [task('t1', 'a'), task('t2', 'b')] }, { config: cfg({ parallel: true }), fake: { delayMs: 10_000 }, over: { signal: ac.signal } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    ac.abort()
    const { outcome, board, fake, ctx } = await pending
    expect(outcome).toBe('stopped')
    expect(fake.stopped).toContain('r1')
    expect(board.map((s) => [s.status, s.abortReason])).toEqual([
      ['aborted', 'stopped'],
      ['aborted', 'stopped'],
    ])
    expect(ctx.transcript.filter((e) => e.kind === 'task').map((e) => e.status)).toEqual(['aborted', 'aborted'])
    // 作業用のコピーができているので、あとで片付けられるように、控えは残る
    expect(board[0].agent).toMatchObject({ kind: 'claude', key: 't1' })
  })

  it('失敗したエージェントの作業は、中止になる（ログインしていない・時間切れ・そのほか）', async () => {
    const login = await run({ tasks: [task('t1', 'a')] }, { fake: { respond: () => ({ fail: 'Not logged in · Please run /login' }) } })
    expect(login.board[0]).toMatchObject({ status: 'aborted', abortReason: 'error', error: 'agent_not_logged_in[claude]: Not logged in · Please run /login' })
    expect(login.outcome).toBe('failed')
    // 契約の利用枠の上限：枠の種類と、戻る時刻を、エラーの頭に入れる（画面が、日本語で出す）
    const limited = await run({ tasks: [task('t1', 'a')] }, { fake: { respond: () => ({ fail: "You've hit your session limit · resets 5pm", limit: { type: 'five_hour', resetsAt: 1795258800 } }) } })
    expect(limited.board[0].error).toBe("agent_usage_limit[claude] five_hour 1795258800: You've hit your session limit · resets 5pm")
    // 知らせが無くても、文面で分かれば、同じ扱い（Codex など）
    const codex = await run({ tasks: [task('t1', 'b')] }, { fake: { respond: () => ({ fail: "You've hit your usage limit. Try again later." }) } })
    expect(codex.board[0].error).toMatch(/^agent_usage_limit\[codex\] unknown 0: /)
    const other = await run({ tasks: [task('t1', 'b')] }, { fake: { respond: () => ({ fail: 'model overloaded' }) } })
    expect(other.board[0].error).toBe('agent_failed: model overloaded')
    const slow: AgentRunner = {
      run: async (job: AgentJob) => ({ process: { exitCode: null, timedOut: true, stopped: false, stderr: '' }, branch: `maic/${job.runId}/${job.taskId}`, diff: { diff: '', truncated: false, files: [], additions: 0, deletions: 0 } }),
      stop: () => undefined,
    }
    const timeout = await run({ tasks: [task('t1', 'a')] }, { runner: slow })
    expect(timeout.board[0]).toMatchObject({ status: 'aborted', error: 'agent_timeout' })
    // エージェントを動かせない環境（窓口が無い）
    const none = await run({ tasks: [task('t1', 'a')] }, { over: { agents: undefined } })
    expect(none.board[0]).toMatchObject({ status: 'aborted', error: 'agent_unavailable' })
  })
})

describe('中断からの復帰（エンジン）', () => {
  const interrupted = (over: Partial<TaskState> = {}): TaskState => ({
    taskId: 't1',
    status: 'interrupted',
    attempts: 1,
    rejects: 0,
    agent: { kind: 'claude', key: 't1', sessionId: 's-9', files: [], additions: 0, deletions: 0 },
    ...over,
  })

  it('「続きから」：同じエージェントに、続きとして頼む。続きのための ID が無ければ、作業用のコピーのいまの状態から頼み直す', async () => {
    expect(hasPendingRecovery([interrupted()])).toBe(true)
    const chosen = recoverTask([interrupted()], 't1', 'continue')
    expect(hasPendingRecovery(chosen)).toBe(false)
    const resumed = await run({ tasks: [task('t1', 'a')] }, { board: chosen })
    expect(resumed.outcome).toBe('completed')
    expect(resumed.fake.jobs[0]).toMatchObject({ taskId: 't1', resume: 's-9' })
    expect(resumed.fake.jobs[0].prompt).toContain('# 続きから')
    expect(resumed.board[0]).toMatchObject({ status: 'done', attempts: 2 })
    expect(resumed.board[0].recovery).toBeUndefined()

    const noId = recoverTask([interrupted({ agent: { kind: 'claude', key: 't1', files: [], additions: 0, deletions: 0 } })], 't1', 'continue')
    const fresh = await run({ tasks: [task('t1', 'a')] }, { board: noId })
    expect(fresh.fake.jobs[0].resume).toBeUndefined()
    expect(fresh.fake.jobs[0].prompt).toContain('# 指示書\nt1 を実装する')
    expect(fresh.fake.jobs[0].prompt).toContain('# 中断からの続き（新しく頼み直しています）')
  })

  it('「残す」「捨てる」を選んだ作業は中止になり、それに依存する作業も中止になる。残りは進む', async () => {
    const board: TaskState[] = [interrupted(), { taskId: 't2', status: 'waiting', attempts: 0, rejects: 0 }, { taskId: 't3', status: 'waiting', attempts: 0, rejects: 0 }]
    const kept = recoverTask(board, 't1', 'keep')
    expect(kept[0]).toMatchObject({ status: 'aborted', abortReason: 'stopped', recovery: 'keep' })
    expect(recoverTask(board, 't1', 'discard')[0]).toMatchObject({ status: 'aborted', recovery: 'discard' })
    // 中断していない作業には、効かない
    expect(recoverTask(board, 't2', 'discard')[1].status).toBe('waiting')
    const { outcome, board: after, fake } = await run({ tasks: [task('t1', 'a'), task('t2', 'a', ['t1']), task('t3', 'b')] }, { board: kept })
    expect(after.map((s) => [s.status, s.abortReason])).toEqual([
      ['aborted', 'stopped'],
      ['aborted', 'dependency'],
      ['done', undefined],
    ])
    expect(fake.jobs.map((j) => j.taskId)).toEqual(['t3'])
    expect(outcome).toBe('completed')
  })

  it('全部の作業を「残す」か「捨てる」にしたときは、選んだとおりに終わったので、失敗ではなく「停止」になる', async () => {
    const board: TaskState[] = [interrupted(), { taskId: 't2', status: 'waiting', attempts: 0, rejects: 0 }]
    const kept = recoverTask(board, 't1', 'keep')
    const all = await run({ tasks: [task('t1', 'a'), task('t2', 'a', ['t1'])] }, { board: kept })
    expect(all.outcome).toBe('stopped')
    expect(all.fake.jobs).toHaveLength(0)
    // 選んでいないのに、どれも終わらなかった（失敗した）ときは、いままでどおり「失敗」
    const failed = await run({ tasks: [task('t1', 'a')] }, { fake: { respond: () => ({ fail: 'boom' }) } })
    expect(failed.outcome).toBe('failed')
  })
})

describe('通信の一時的な失敗のやり直し', () => {
  const one = seat('s')
  const call = async (errors: string[], delays?: number[]) => {
    let n = 0
    const provider = createMockProvider({ respond: () => (n < errors.length ? { text: '', error: errors[n++] } : '答え') })
    const result = await runSteps([{ id: 'answer', seatIds: ['s'], order: 'sequential', context: { type: 'transcript', view: 'all' }, kind: 'message' }], {
      runId: 'r1',
      seats: [one],
      transcript: [userEntry('質問')],
      resolveProvider: () => provider,
      budgetUsd: 1,
      retryDelaysMs: delays ?? [0, 0],
    })
    return { provider, entry: result.transcript[result.transcript.length - 1], outcome: result.outcome }
  }

  it('混雑や通信の切断は、回数の上限つきで、間を空けてやり直す', async () => {
    const ok = await call(['HTTP 503: overloaded', 'network: connection reset'])
    expect(ok.entry).toMatchObject({ status: 'done', content: '答え', retries: 2 })
    // なぜやり直したかが、残る（エラーの文面だけ）
    expect(ok.entry.retryNotes).toEqual(['HTTP 503: overloaded', 'network: connection reset'])
    expect(ok.provider.requests).toHaveLength(3)
    // 上限を超えたら、失敗として残す
    const exhausted = await call(['HTTP 429: rate limit', 'HTTP 429: rate limit', 'HTTP 429: rate limit'])
    expect(exhausted.entry).toMatchObject({ status: 'error', error: 'HTTP 429: rate limit', retries: 2 })
    expect(exhausted.provider.requests).toHaveLength(3)
    // 間を空ける回数を 0 にすると、やり直さない
    expect((await call(['HTTP 503: overloaded'], [])).provider.requests).toHaveLength(1)
  })

  it('やり直しても通らない失敗（要求の間違い・残高不足・キーが無効）は、やり直さない', async () => {
    for (const error of ['HTTP 400: bad request', 'HTTP 401: invalid key', 'HTTP 429 [insufficient_quota]: You exceeded your current quota', 'refusal: no']) {
      const r1 = await call([error])
      expect(r1.entry).toMatchObject({ status: 'error', error })
      expect(r1.entry.retries).toBeUndefined()
      expect(r1.provider.requests).toHaveLength(1)
    }
    expect(isTransientError('HTTP 529: overloaded')).toBe(true)
    expect(isTransientError('Failed to fetch')).toBe(true)
    expect(isTransientError('HTTP 404: model not found')).toBe(false)
    expect(isTransientError('HTTP 402: payment required')).toBe(false)
  })
})

describe('比較検証のための読み取り：モデルごとのトークン数', () => {
  it('Claude Code：result の modelUsage を、モデルごとに読む（下請けのぶんも入っている）。無ければ、usage から読む', () => {
    const p = createAgentParser('claude')
    expect(p.tokens()).toBeUndefined()
    p.push(
      '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"s-1","total_cost_usd":0.5,"usage":{"input_tokens":10,"cache_read_input_tokens":90,"output_tokens":20},"modelUsage":{"claude-big":{"inputTokens":1000,"outputTokens":200,"cacheReadInputTokens":5000,"cacheCreationInputTokens":300,"costUSD":0.4},"claude-small":{"inputTokens":50,"outputTokens":10,"cacheReadInputTokens":0,"cacheCreationInputTokens":0,"costUSD":0.1}}}',
    )
    expect(p.tokens()).toEqual({
      scope: 'tree',
      costUsd: 0.5,
      models: [
        { model: 'claude-big', inputTokens: 1000, cachedInputTokens: 5000, cacheWriteTokens: 300, outputTokens: 200, costUsd: 0.4 },
        { model: 'claude-small', inputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10, costUsd: 0.1 },
      ],
    })
    // これまでの読み取り（画面に出す費用と、トークン数）は、変わらない
    expect(p.summary()).toMatchObject({ costUsd: 0.5, usage: { promptTokens: 100, completionTokens: 20 } })

    const plain = createAgentParser('claude')
    plain.push('{"type":"result","subtype":"success","is_error":false,"result":"ok","usage":{"input_tokens":10,"cache_read_input_tokens":90,"cache_creation_input_tokens":5,"output_tokens":20}}')
    expect(plain.tokens()).toEqual({ scope: 'main', models: [{ inputTokens: 10, cachedInputTokens: 90, cacheWriteTokens: 5, outputTokens: 20 }] })
  })

  it('Codex CLI：turn.completed の usage を足し合わせる。入力は、キャッシュから読んだぶんを分ける。モデルの名前は、知らせない', () => {
    const p = createAgentParser('codex')
    p.push('{"type":"turn.completed","usage":{"input_tokens":24763,"cached_input_tokens":24448,"output_tokens":122,"reasoning_output_tokens":0}}')
    p.push('{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":50,"reasoning_output_tokens":7}}')
    expect(p.tokens()).toEqual({ scope: 'main', models: [{ inputTokens: 315 + 600, cachedInputTokens: 24448 + 400, cacheWriteTokens: 0, outputTokens: 172, reasoningTokens: 7 }] })
    expect(p.summary().usage).toEqual({ promptTokens: 25763, completionTokens: 172 })
  })

  it('実行の記録（Entry）に、トークン数と、続きとして頼んだ呼び出しかどうかが残る', async () => {
    const tokens = [{ model: 'claude-big', input: 100, cachedInput: 900, cacheWrite: 20, output: 30 }]
    const provider = api({ review: (_req, n) => (n === 1 ? '{"pass": false, "reason": "直して"}' : PASS) })
    const { ctx, outcome } = await run({ tasks: [task('t1', 'a')] }, { api: provider, fake: { respond: () => ({ tokens, costUsd: 0.2 }) } })
    expect(outcome).toBe('completed')
    const work = ctx.transcript.filter((e) => e.kind === 'task')
    expect(work).toHaveLength(2)
    expect(work[0].agentUsage).toEqual({ scope: 'tree', costUsd: 0.2, sessionId: 'fake-session-1', models: [{ model: 'claude-big', inputTokens: 100, cachedInputTokens: 900, cacheWriteTokens: 20, outputTokens: 30 }] })
    // 差し戻しのあとの呼び出しは、同じセッションの続き
    expect(work[1].agentUsage).toMatchObject({ sessionId: 'fake-session-1', resumed: true })
  })
})

describe('比較検証のための実行の形', () => {
  it('reviewByManager：レビューの席が無くても、マネージャー席が、差分のレビュー（指摘）をしてから、確認する。同じ会社のモデルでもよい', async () => {
    const provider = api()
    const { outcome, board, ctx } = await run({ tasks: [task('t1', 'a')] }, { seats: [m, a], api: provider })
    // ふだんは、レビューの席が無ければ、レビューはしない
    expect(outcome).toBe('completed')
    expect(board[0].agent?.findings).toBeUndefined()
    expect(ctx.transcript.some((e) => e.kind === 'report')).toBe(true)

    const fake = createFakeAgentRunner()
    const reviewed = new RunContext({ runId: 'r2', seats: [m, a], transcript: [userEntry('検索の機能を足して')], resolveProvider: () => provider, budgetUsd: 10, newId: idGen(), agents: fake })
    const result = await executePlan(reviewed, { plan: { tasks: [task('t1', 'a')] }, config: cfg(), request: '検索の機能を足して', reviewByManager: true, noReport: true })
    expect(result.outcome).toBe('completed')
    expect(result.board[0]).toMatchObject({ status: 'done', agent: { reviewerName: 'マネージャー', findings: ['t1.txt：空のファイルの扱いが抜けています'] } })
    // 呼び出しは、作業 → レビュー → 確認。最終報告は、書かない
    expect(reviewed.transcript.filter((e) => e.seatId !== null).map((e) => [e.kind, e.seatId, e.stepId])).toEqual([
      ['task', 'a', 'task-t1-1'],
      ['review', 'm', 'xreview-t1-1'],
      ['review', 'm', 'review-t1-1'],
    ])
  })
})

describe('途中で切れた応答と、空の返事', () => {
  const one = seat('s')
  const CUT = `${STREAM_CUT} [events=1 last=response.created state=in_progress text=0]`
  // 入力 1トークン 0.001ドル、出力 1トークン 0.002ドル
  const priced = { id: 'mock/model', name: 'm', promptPrice: 0.001, completionPrice: 0.002 }
  const run = async (replies: (string | MockReply)[], options: Partial<RunContextOptions> = {}) => {
    let n = 0
    const provider = createMockProvider({ respond: () => replies[Math.min(n++, replies.length - 1)] })
    const result = await runSteps([{ id: 'answer', seatIds: ['s'], order: 'sequential', context: { type: 'transcript', view: 'all' }, kind: 'message' }], {
      runId: 'r1',
      seats: [one],
      transcript: [userEntry('質問')],
      resolveProvider: () => provider,
      budgetUsd: 100,
      modelInfo: () => priced,
      ...options,
    })
    return { provider, result, entry: result.transcript[result.transcript.length - 1] }
  }

  it('自動のやり直しは、1回まで', async () => {
    expect(LIMITS.retryDelaysMs).toHaveLength(1)
    const r = await run([{ text: '', error: 'HTTP 503: overloaded' }, { text: '', error: 'HTTP 503: overloaded' }, '答え'], { retryDelaysMs: [0] })
    expect(r.provider.requests).toHaveLength(2)
    expect(r.entry).toMatchObject({ status: 'error', retries: 1 })
  })

  it('途中で切れた応答は、1回やり直す。切れた記録を残し、切れた呼び出しの入力の料金（見積もり）も、費用と予算に数える', async () => {
    expect(isStreamCut(CUT)).toBe(true)
    expect(isTransientError(CUT)).toBe(true)
    const r = await run([{ text: '', error: CUT }, { text: '答え', promptTokens: 10, completionTokens: 5 }], { retryDelaysMs: [0] })
    expect(r.entry).toMatchObject({ status: 'done', content: '答え', retries: 1, retryNotes: [CUT], costEstimated: true })
    // 2回目の料金（10×0.001＋5×0.002＝0.02）に、切れた1回目の入力の見積もりが足される
    expect(r.entry.wastedCostUsd).toBeGreaterThan(0)
    expect(r.entry.costUsd).toBeCloseTo(0.02 + r.entry.wastedCostUsd!)
    expect(r.result.spentUsd).toBeCloseTo(r.entry.costUsd!)

    // やり直しても切れたら、失敗として残す。2回ぶんの見積もりを、費用に数える
    const twice = await run([{ text: '', error: CUT }], { retryDelaysMs: [0] })
    expect(twice.provider.requests).toHaveLength(2)
    expect(twice.entry).toMatchObject({ status: 'error', error: CUT, retries: 1 })
    expect(twice.entry.costUsd).toBeCloseTo(2 * r.entry.wastedCostUsd!)
    expect(twice.result.spentUsd).toBeCloseTo(twice.entry.costUsd!)

    // 通信の失敗でも、切れたのではないもの（つながらなかった）には、料金を数えない
    const refused = await run([{ text: '', error: 'network: connection refused' }, '答え'], { retryDelaysMs: [0] })
    expect(refused.entry.wastedCostUsd).toBeUndefined()
  })

  it('出力の上限を、考える分で使い切って、答えが空のとき：やり直さずに、失敗として知らせる。料金は、数える', async () => {
    const r = await run([{ text: '', truncated: true, promptTokens: 50, completionTokens: 4096, reasoningTokens: 4096 }], { retryDelaysMs: [0], maxTokens: 4096 })
    expect(r.provider.requests).toHaveLength(1)
    expect(r.entry.status).toBe('error')
    expect(r.entry.error).toBe('output_limit: no answer within the output limit (max 4096, used 4096, reasoning 4096)')
    expect(r.entry.retries).toBeUndefined()
    expect(r.entry.truncated).toBeUndefined()
    // 50×0.001＋4096×0.002
    expect(r.entry.costUsd).toBeCloseTo(0.05 + 8.192)
    expect(r.result.spentUsd).toBeCloseTo(r.entry.costUsd!)
    expect(r.result.outcome).toBe('failed')
    // 途中まで書けていれば、いままでどおり「途中で切れた」
    const partial = await run([{ text: '途中まで', truncated: true }])
    expect(partial.entry).toMatchObject({ status: 'done', content: '途中まで', truncated: true })
  })

  it('モデルが何も書かずに終えたとき：空の返事を、成功にしない', async () => {
    const r = await run([{ text: '   ', promptTokens: 20, completionTokens: 3 }])
    expect(r.provider.requests).toHaveLength(1)
    expect(r.entry).toMatchObject({ status: 'error', error: 'empty_reply: the model returned no text (output tokens 3)' })
    expect(r.result.spentUsd).toBeCloseTo(0.02 + 0.006)
  })
})

describe('エージェントへの指示に添える、ツールごとの一言', () => {
  const task = { id: 't1', seatId: 's', instruction: 'calc.js を直す', doneCriteria: '- テストが通る', dependsOn: [] }
  it('Antigravity CLI には、一覧や中身を見る道具の名前を添える（コマンドが1つ断られると、回が終わるため）', async () => {
    const { agentBrief, AGENT_RULES } = await import('./prompts')
    const agy = agentBrief(task, [], '実装係', 'antigravity')
    expect(agy.startsWith(AGENT_RULES)).toBe(true)
    expect(agy).toContain('list_dir')
    expect(agy).toContain('view_file')
    // agy 1.5.12 の名前も書く（read_file・write_file・edit_file。run_command に Cwd が無い）
    expect(agy).toContain('read_file')
    expect(agy).toContain('write_file')
    expect(agy).toContain('run_workflow')
    // ほかのエージェントには、添えない
    for (const kind of ['claude', 'codex', 'gemini', undefined]) expect(agentBrief(task, [], '実装係', kind)).not.toContain('list_dir')
    // どのエージェントにも、一覧や中身はコマンドではなく道具で見る・1つ断られてもやめない、を伝える
    expect(AGENT_RULES).toContain('ファイルを読む道具')
    expect(AGENT_RULES).toContain('1つ断られても')
  })
})
