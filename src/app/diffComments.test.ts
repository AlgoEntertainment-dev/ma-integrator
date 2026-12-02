import { describe, expect, it } from 'vitest'
import { commentStatus, createMockProvider, criteriaOf, placeComment, sendComments, type ChatRequest, type DiffComment, type MockProvider, type Plan, type TaskState } from '../engine'
import { devAgents, type DevAgents } from '../platform/devAgents'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore, type Core } from './core'
import type { Conversation, RunRecord } from './types'

// 0.6.0（C）差分にコメントして差し戻す・（E）公式のアプリで直して、読み直す。本物のエージェントは呼ばない

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 800; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const sys = (req: ChatRequest): string => req.messages[0].content
const all = (req: ChatRequest): string => req.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n')
const PLAN = JSON.stringify({ tasks: [{ id: 'a', seat: '実装係', instruction: 'a を作る', doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: [] }] })

/** 確認の条件の数は、指示に書かれた「差分へのコメント」の数だけ増える。コメントの条件は、fixed() が true のときだけ満たす */
const manager = (fixed: () => boolean): MockProvider =>
  createMockProvider({
    delayMs: 1,
    respond: (req) => {
      const comments = new Set(all(req).match(/差分へのコメント\d+/g) ?? []).size
      const criteria = [...[1, 2, 3].map((index) => ({ index, met: true, evidence: 'ok' })), ...Array.from({ length: comments }, (_, i) => ({ index: 4 + i, met: fixed(), evidence: fixed() ? '直っている' : 'まだ' }))]
      return {
        text: sys(req).includes('タスクに分け')
          ? PLAN
          : sys(req).includes('"findings"')
            ? '{"findings":[],"summary":"問題ありません"}'
            : sys(req).includes('"criteria"')
              ? JSON.stringify({ criteria, issues: [], summary: 'ok' })
              : '最終報告です',
        costUsd: 0.001,
      }
    },
  })

interface Rig {
  core: Core
  dev: DevAgents
  conv(): Conversation
  run(): RunRecord
  task(): TaskState
}

async function rig(fixed: () => boolean = () => true): Promise<Rig> {
  const mock = manager(fixed)
  const dev = devAgents({ delayMs: 1, registered: ['codex'] })
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      // 0.6.13：人が押す取り込みの流れを試すので、自動の取り込みは切る
      storage: memoryStorage({ settings: { autoIntegrate: false } }),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      agents: dev.platform,
      workspace: dev.workspace,
    },
    () => undefined,
  )
  await core.init()
  const conv = (): Conversation => core.getState().conversations[0]
  await until(() => core.getState().models.agent?.status === 'ready', 'agent list')
  const convId = conv().id
  core.handle({ type: 'seat_update', convId, seatId: conv().seats[0].id, patch: { name: 'マネージャー', providerId: 'mock', modelId: 'mock/model' } })
  core.handle({ type: 'seat_add', convId })
  const [m, worker] = conv().seats
  core.handle({ type: 'seat_update', convId, seatId: worker.id, patch: { name: '実装係', providerId: 'agent', modelId: 'codex' } })
  core.handle({ type: 'mode_set', convId, change: { roles: 'manager', parallel: true, managerSeatId: m.id } })
  dev.setWorkspace(convId, { path: '/repo', git: true })
  core.handle({ type: 'workspace_sync', convId })
  await until(() => !!conv().workspace, 'workspace')
  core.handle({ type: 'send', convId, text: '作って' })
  await until(() => conv().runs.at(-1)?.status === 'awaiting_approval', 'plan')
  core.handle({ type: 'plan_approve', convId })
  await until(() => conv().runs.at(-1)?.status === 'completed', 'done')
  const run = (): RunRecord => conv().runs[conv().runs.length - 1]
  return { core, dev, conv, run, task: () => run().board!.find((s) => s.taskId === 'a')! }
}

const line = (file: string, n: number, text: string) => ({ file, line: n, side: 'new' as const, context: `+const x = ${n}`, text })

describe('差分にコメントして差し戻す（0.6.0・C）', () => {
  it('2つのコメントを付けて差し戻すと、作業者に場所と中身が渡り、確認で、コメントごとに「直った」になる', async () => {
    const r = await rig()
    const ids = { convId: r.conv().id, runId: r.run().id, taskId: 'a' }
    r.core.handle({ type: 'diff_comment', ...ids, add: line('src/a.ts', 12, 'null のときに落ちる') })
    r.core.handle({ type: 'diff_comment', ...ids, add: line('src/b.ts', 3, '名前が分かりにくい') })
    // 形のおかしいものは、入らない
    r.core.handle({ type: 'diff_comment', ...ids, add: { file: '', line: 0, side: 'new', context: '', text: 'x' } })
    expect(r.task().comments?.map((c) => [c.file, c.line, c.sent])).toEqual([
      ['src/a.ts', 12, undefined],
      ['src/b.ts', 3, undefined],
    ])
    const doneCriteria = (): string => r.run().plan!.tasks[0].doneCriteria
    expect(r.task().comments!.map((c) => commentStatus(c, doneCriteria(), r.task()))).toEqual(['draft', 'draft'])
    // 下書きは、外せる
    r.core.handle({ type: 'diff_comment', ...ids, add: line('src/c.ts', 1, '消す') })
    r.core.handle({ type: 'diff_comment', ...ids, remove: r.task().comments![2].id })
    expect(r.task().comments).toHaveLength(2)
    const jobs = r.dev.runner.jobs.length
    r.core.handle({ type: 'diff_send_back', ...ids })
    await until(() => r.dev.runner.jobs.length > jobs, 'redo')
    const prompt = r.dev.runner.jobs.at(-1)!.prompt
    expect(prompt).toContain('src/a.ts の 12行目')
    expect(prompt).toContain('null のときに落ちる')
    expect(prompt).toContain('+const x = 12')
    expect(prompt).toContain('src/b.ts の 3行目')
    await until(() => r.run().status === 'completed', 'checked again')
    expect(criteriaOf(doneCriteria())).toHaveLength(5)
    expect(r.task().comments!.map((c) => [c.sent, commentStatus(c, doneCriteria(), r.task())])).toEqual([
      [1, 'fixed'],
      [1, 'fixed'],
    ])
    // 送ったコメントは、外せない
    r.core.handle({ type: 'diff_comment', ...ids, remove: r.task().comments![0].id })
    expect(r.task().comments).toHaveLength(2)
  })

  it('0.6.5：差し戻しを始められないあいだ（ほかの実行が動いている など）は、コメントを「送った」にしない', async () => {
    const r = await rig()
    const first = r.run()
    const ids = { convId: r.conv().id, runId: first.id, taskId: 'a' }
    r.core.handle({ type: 'diff_comment', ...ids, add: line('src/a.ts', 12, 'null のときに落ちる') })
    // 次の依頼の計画が、承認を待っている
    r.core.handle({ type: 'send', convId: ids.convId, text: '次も作って' })
    await until(() => !!r.conv().askIntegrate, 'ask to integrate')
    r.core.handle({ type: 'send_choice', convId: ids.convId, choice: 'continue' })
    await until(() => r.conv().runs.at(-1)?.status === 'awaiting_approval', 'next plan')
    const jobs = r.dev.runner.jobs.length
    r.core.handle({ type: 'diff_send_back', ...ids })
    await new Promise((ok) => setTimeout(ok, 50))
    const target = r.conv().runs.find((x) => x.id === first.id)!.board!.find((s) => s.taskId === 'a')!
    expect(target.comments?.map((c) => c.sent)).toEqual([undefined])
    expect(target.status).toBe('done')
    // 0.6.6（ISSUES 286）：始められなかった理由が、作業の記録に残る
    expect(target.sendBackBlocked?.reason).toBe('open')
    expect(r.dev.runner.jobs.length).toBe(jobs)
  })

  it('直っていないコメントは「まだ」（差し戻しの上限まで、いつもどおり差し戻す）', () => {
    const plan: Plan = { tasks: [{ id: 'a', seatId: 'w', instruction: 'x', doneCriteria: '- テストが通る', dependsOn: [] }] }
    const comment: DiffComment = { id: 'c1', file: 'a.ts', line: 2, side: 'new', context: '', text: '直して' }
    const state: TaskState = { taskId: 'a', status: 'done', attempts: 1, rejects: 0, comments: [comment] }
    const out = sendComments(plan, state)!
    const sent = out.comments[0]
    const criteria = out.plan.tasks[0].doneCriteria
    expect(criteriaOf(criteria)).toEqual(['テストが通る', sent.criterion])
    expect(commentStatus(sent, criteria, { status: 'working' })).toBe('fixing')
    expect(commentStatus(sent, criteria, { status: 'done', verdicts: [{ met: true, evidence: '' }, { met: false, evidence: 'まだ' }] })).toBe('still')
    expect(commentStatus(sent, criteria, { status: 'done', verdicts: [{ met: true, evidence: '' }, { met: true, evidence: '' }] })).toBe('fixed')
    // 下書きが無ければ、送らない
    expect(sendComments(out.plan, { ...state, comments: out.comments })).toBeUndefined()
  })

  it('直したあと行がずれたら、同じ中身のいちばん近い行に出す。行が無くなれば、出す場所なし（ファイルの頭にまとめる）', () => {
    const rows = (texts: string[]) => texts.map((text, i) => ({ no: i + 7, side: 'new' as const, text }))
    const c = { line: 10, side: 'new' as const, lineText: '- `R` キー：リスタート' }
    // 0.6.0 の試し：見出しの下に1行足したので、10行目 → 11行目
    expect(placeComment(c, rows(['## 操作方法', 'キーボードで遊びます。', '', '- `←` / `→`', '- `R` キー：リスタート']))).toBe(11)
    expect(placeComment(c, rows(['## 操作方法', '', '- `←` / `→`', '- `R` キー：リスタート']))).toBe(10)
    expect(placeComment(c, rows(['## 操作方法', '', '- `←` / `→`', '- `R` キー：最初からやり直す']))).toBeUndefined()
    // 中身を持たない古いコメントは、行の番号のまま（その行が差分に無ければ、出す場所なし）
    expect(placeComment({ line: 8, side: 'new' }, rows(['a', 'b']))).toBe(8)
    expect(placeComment({ line: 30, side: 'new' }, rows(['a', 'b']))).toBeUndefined()
    // 消した行は、古い側の番号で探す
    expect(placeComment({ line: 8, side: 'old', lineText: 'b' }, [{ no: 8, side: 'new', text: 'b' }, { no: 9, side: 'old', text: 'b' }])).toBe(9)
  })
})

describe('公式のアプリで直して、読み直す（0.6.0・E）', () => {
  it('戻ったら、変更を読み直して、差分とテストを取り直す。取り込む前の作業だけ', async () => {
    const r = await rig()
    const ids = { convId: r.conv().id, runId: r.run().id, taskId: 'a' }
    r.core.handle({ type: 'task_reread', ...ids })
    await until(() => (r.task().agent?.humanEdits ?? 0) === 1, 'reread')
    expect(r.dev.rereads).toEqual([`${r.run().id}/${r.task().agent!.key}`])
    expect(r.task().agent).toMatchObject({ files: ['human.txt'], additions: 1, test: { command: 'npm test', passed: true } })
    // 取り込んだあとは、読み直さない
    r.core.handle({ type: 'agent_integrate', convId: r.conv().id, runId: r.run().id })
    await until(() => r.run().integration?.status === 'merged', 'merged')
    r.core.handle({ type: 'task_reread', ...ids })
    await tick(20)
    expect(r.dev.rereads).toHaveLength(1)
  })
})
