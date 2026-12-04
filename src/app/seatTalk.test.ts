import { describe, expect, it } from 'vitest'
import { createMockProvider, parseTalk, type ChatRequest, type MockProvider, type Plan, type TaskState } from '../engine'
import { devAgents, type DevAgents } from '../platform/devAgents'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore, type Core } from './core'
import type { Conversation, RunRecord } from './types'
import { canHandover, canInterrupt, handedOverTask, seatBarStatus, seatDelivery, seatNextMove, seatTabs } from './seatTabs'

// 0.6.0（A）：席ごとのタブから、作業者に直接話しかける・全体で、マネージャーと話す。本物のエージェントは呼ばない

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label: string | (() => string) = 'condition'): Promise<void> {
  const end = Date.now() + 4000
  while (Date.now() < end) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${typeof label === 'string' ? label : label()}`)
}

const sys = (req: ChatRequest): string => req.messages[0].content
const all = (req: ChatRequest): string => req.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n')
/** 確認の条件の数（指示に、番号で並べてある） */
const criteriaCount = (req: ChatRequest): number => {
  const section = all(req).split('## 完成の条件（番号で答える）\n')[1]?.split('\n\n')[0] ?? ''
  return section.split('\n').filter((l) => /^\d+\. /.test(l)).length
}

const ONE = JSON.stringify({ tasks: [{ id: 'a', seat: '実装係', instruction: 'a を作る', doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: [] }] })
const TWO = JSON.stringify({
  tasks: [
    { id: 'a', seat: '実装係', instruction: 'a を作る', doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: [] },
    { id: 'b', seat: '実装係', instruction: 'b を作る', doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: ['a'] },
  ],
})

interface Rig {
  core: Core
  dev: DevAgents
  mock: MockProvider
  convId: string
  managerId: string
  workerId: string
  conv(): Conversation
  run(): RunRecord
  task(id?: string): TaskState
  /** マネージャーへの話しかけへの答え（JSON） */
  talk: { answer: () => unknown }
  start(): Promise<void>
}

/** 0.6.35：ターミナルで引き継ぐ口（試しでは、開いた記録だけ残す） */
type Handover = (convId: string, runId: string, taskKey: string, kind: string, session: string | undefined) => Promise<void>

async function rig(kind: 'codex' | 'claude', plan = ONE, delayMs = 120, handover?: Handover): Promise<Rig> {
  const talk = { answer: (): unknown => ({ action: 'reply', seat: '', text: '', tasks: [], decision: '', reply: 'わかりました' }) }
  const mock = createMockProvider({
    delayMs: 1,
    respond: (req) => ({
      text: sys(req).includes('作業の途中で、人（ユーザー）が、あなたに話しかけました')
        ? JSON.stringify(talk.answer())
        : sys(req).includes('タスクに分け')
          ? plan
          : sys(req).includes('"findings"')
            ? '{"findings":[],"summary":"問題ありません"}'
            : sys(req).includes('"criteria"')
              ? JSON.stringify({ criteria: Array.from({ length: criteriaCount(req) }, (_, i) => ({ index: i + 1, met: true, evidence: 'ok' })), issues: [], summary: 'ok' })
              : '最終報告です',
      costUsd: 0.001,
    }),
  })
  const dev = devAgents({ delayMs, registered: [kind] })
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
      ...(handover ? { play: { workspace: { handover } } as unknown as Parameters<typeof createCore>[0]['play'] } : {}),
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
  core.handle({ type: 'seat_update', convId, seatId: worker.id, patch: { name: '実装係', providerId: 'agent', modelId: kind } })
  core.handle({ type: 'mode_set', convId, change: { roles: 'manager', parallel: true, managerSeatId: m.id } })
  dev.setWorkspace(convId, { path: '/repo', git: true })
  if (kind === 'claude') await dev.admin.setCommands(convId, { allowed: [], consent: ['claude'] })
  core.handle({ type: 'workspace_sync', convId })
  await until(() => !!conv().workspace && (kind !== 'claude' || conv().workspace?.consent?.includes('claude') === true), 'workspace')
  const run = (): RunRecord => conv().runs[conv().runs.length - 1]
  return {
    core,
    dev,
    mock,
    convId,
    managerId: m.id,
    workerId: worker.id,
    conv,
    run,
    task: (id = 'a') => run().board!.find((s) => s.taskId === id)!,
    talk,
    async start() {
      core.handle({ type: 'send', convId, text: '作って' })
      await until(() => run()?.status === 'awaiting_approval', () => `plan ${JSON.stringify({ runs: conv().runs.map((x) => ({ s: x.status, e: x.planError, err: x.error })), ask: conv().askIntegrate, ws: conv().workspace })}`)
      core.handle({ type: 'plan_approve', convId })
      await until(() => run().board?.find((s) => s.taskId === 'a')?.status === 'working' && dev.runner.jobs.length === 1, 'working')
    },
  }
}

const talkTo = (r: Rig, seatId: string) => r.conv().entries.filter((e) => e.to === seatId)

describe('席のタブから、作業者に直接話しかける（0.6.0・A）', () => {
  it('区切りで伝える：いまの呼び出しが終わったところで、同じセッションの続きとして渡し、確認にも伝える', async () => {
    const r = await rig('codex')
    await r.start()
    r.core.handle({ type: 'seat_message', convId: r.convId, seatId: r.workerId, text: 'ボタンは青にして' })
    await until(() => r.run().status === 'completed', 'done')
    expect(talkTo(r, r.workerId).map((e) => [e.content, e.delivery, e.runId])).toEqual([['ボタンは青にして', 'boundary', r.run().id]])
    const jobs = r.dev.runner.jobs
    expect(jobs).toHaveLength(2)
    expect(jobs[1].resume).toBeTruthy()
    expect(jobs[1].prompt).toContain('# 人からの話しかけ')
    expect(jobs[1].prompt).toContain('ボタンは青にして')
    expect(r.task().direct).toEqual(['ボタンは青にして'])
    expect(r.task().unheard).toBeUndefined()
    // マネージャーの確認にも、人が直接伝えたことが渡る
    expect(r.mock.requests.some((q) => all(q).includes('# 人が、作業者に直接伝えたこと') && all(q).includes('ボタンは青にして'))).toBe(true)
    // 最終報告にも渡す（渡さないと、範囲の外の変更と書かれる。0.6.0 の試し）
    const report = r.mock.requests.find((q) => sys(q).includes('ユーザーへの最終報告を書いてください'))!
    expect(all(report)).toContain('a：ボタンは青にして')
    expect(all(report)).toContain('範囲の外の変更と書かない')
  })

  it('今すぐ割り込む：その作業だけを止めて、止めたところから、続きとして渡す', async () => {
    const r = await rig('codex', ONE, 400)
    await r.start()
    r.core.handle({ type: 'seat_message', convId: r.convId, seatId: r.workerId, text: 'いったん止めて、先にテストを書いて', now: true })
    await until(() => r.run().status === 'completed', 'done')
    expect(talkTo(r, r.workerId)[0].delivery).toBe('interrupt')
    const jobs = r.dev.runner.jobs
    expect(jobs).toHaveLength(2)
    expect(jobs[1].prompt).toContain('# 人からの割り込み')
    expect(jobs[1].resume).toBeTruthy()
    expect(r.task().status).toBe('done')
    // 実行全体は、止めていない
    expect(r.dev.runner.stopped).toEqual([])
  })

  it('Claude Code は、公式の差し込みで、その場で渡す（新しい呼び出しを足さない）', async () => {
    const r = await rig('claude')
    await r.start()
    r.core.handle({ type: 'seat_message', convId: r.convId, seatId: r.workerId, text: 'ログも出して' })
    await until(() => r.run().status === 'completed', 'done')
    expect(talkTo(r, r.workerId)[0].delivery).toBe('injected')
    expect(seatDelivery(r.conv().seats[1])).toBe('inject')
    expect(r.dev.runner.jobs).toHaveLength(1)
    expect(r.dev.runner.injected.map((i) => i.text)).toEqual(['ログも出して'])
    expect(r.task().direct).toEqual(['ログも出して'])
    expect(r.task().unheard).toBeUndefined()
    expect(r.task().deliverable).toContain('話しかけを受けて直した')
  })

  it('終わったあと・取り込む前は、同じ作業用のコピーで個別に直す。取り込んだあとは、その席だけの小さな実行', async () => {
    const r = await rig('codex', ONE, 1)
    await r.start().catch(() => undefined)
    await until(() => r.run().status === 'completed', 'first')
    const first = r.run().id
    const jobs = r.dev.runner.jobs.length
    // タブ：全体のほかに、作業者の席のタブ。いま頼むと、終わった作業の個別の直しになる
    expect(seatTabs(r.conv())).toMatchObject([{ seatId: r.workerId, name: '実装係', status: 'done', jobs: [{ id: 'a' }] }])
    expect(seatNextMove(r.conv(), r.workerId)).toBe('fix')
    expect(canInterrupt(r.conv(), r.workerId)).toBe(false)
    // 0.6.1：席の帯の印。作業者はタブと同じ、マネージャーは実行の様子（どちらも終わった）
    const bar = seatBarStatus(r.conv())
    expect(bar.get(r.workerId)).toBe('done')
    expect(bar.get(r.conv().mode.managerSeatId ?? r.conv().seats[0].id)).toBe('done')
    r.core.handle({ type: 'seat_message', convId: r.convId, seatId: r.workerId, text: '見出しを大きく' })
    await until(() => r.dev.runner.jobs.length > jobs, 'fix')
    await until(() => r.run().status === 'completed', 'fixed')
    expect(r.run().id).toBe(first)
    expect(talkTo(r, r.workerId).map((e) => e.delivery)).toEqual(['fix'])
    expect(r.dev.runner.jobs.at(-1)!.prompt).toContain('見出しを大きく')
    expect(r.task().humanRejects).toBe(1)
    // 取り込む
    r.core.handle({ type: 'agent_integrate', convId: r.convId, runId: first })
    await until(() => r.conv().runs[0].integration?.status === 'merged', 'merged')
    expect(seatNextMove(r.conv(), r.workerId)).toBe('run')
    r.core.handle({ type: 'seat_message', convId: r.convId, seatId: r.workerId, text: 'フッターも足して' })
    await until(() => r.conv().runs.length === 2 && r.run().status === 'completed', 'seat run')
    const small = r.run()
    expect(small.seatRun).toBe(r.workerId)
    expect(small.plan?.tasks).toMatchObject([{ id: 'd1', seatId: r.workerId, instruction: 'フッターも足して' }])
    expect(r.conv().entries.find((e) => e.runId === small.id && e.seatId === null)).toMatchObject({ content: 'フッターも足して', to: r.workerId, delivery: 'run' })
  })

  it('確認の最中に届いた話しかけは、実行が終わってから、個別の直しで渡す', async () => {
    const r = await rig('codex', ONE, 1)
    await r.start().catch(() => undefined)
    await until(() => r.task().status === 'reviewing' || r.run().status === 'completed', 'reviewing')
    r.core.handle({ type: 'seat_message', convId: r.convId, seatId: r.workerId, text: '色を変えて' })
    await until(() => r.dev.runner.jobs.some((j) => j.prompt.includes('色を変えて')), 'delivered later')
    await until(() => r.run().status === 'completed', 'done')
    expect(r.conv().runs).toHaveLength(1)
    expect(r.task().unheard).toBeUndefined()
  })
})

describe('ターミナルで引き継ぐ（0.6.35）', () => {
  const opened: { convId: string; runId: string; taskKey: string; kind: string; session: string | undefined }[] = []
  const record: Handover = async (convId, runId, taskKey, kind, session) => {
    opened.push({ convId, runId, taskKey, kind, session })
  }

  it('作業者を止めて、ターミナルに渡し、「AI に戻す」まで待つ。戻したら、同じセッションの続きとして、人の一言を添えて続けさせる', async () => {
    opened.length = 0
    const r = await rig('codex', ONE, 400, record)
    await r.start()
    expect(canHandover(r.conv(), r.workerId)).toBe(true)
    r.core.handle({ type: 'seat_handover', convId: r.convId, seatId: r.workerId })
    await until(() => !!r.task().handover && opened.length === 1, 'handed over')
    expect(opened[0]).toMatchObject({ convId: r.convId, runId: r.run().id, taskKey: r.task().agent!.key, kind: 'codex' })
    expect(opened[0].session).toBeTruthy()
    expect(r.task().status).toBe('working')
    expect(handedOverTask(r.conv(), r.workerId)?.taskId).toBe('a')
    expect(canHandover(r.conv(), r.workerId)).toBe(false)
    // 引き継いでいるあいだは、作業者を動かさない（話しかけは、戻すときに渡す）
    r.core.handle({ type: 'seat_message', convId: r.convId, seatId: r.workerId, text: 'ログも見て' })
    await tick(60)
    expect(r.dev.runner.jobs).toHaveLength(1)
    expect(r.run().status).toBe('running')
    // 開き直すと、同じ会話の続きを、もう一度開く
    r.core.handle({ type: 'seat_handover_reopen', convId: r.convId, seatId: r.workerId })
    await until(() => opened.length === 2, 'reopened')
    expect(opened[1].session).toBe(opened[0].session)
    r.core.handle({ type: 'seat_handback', convId: r.convId, seatId: r.workerId, text: 'README は直しておいた' })
    await until(() => r.run().status === 'completed', 'done')
    const jobs = r.dev.runner.jobs
    expect(jobs).toHaveLength(2)
    expect(jobs[1].resume).toBe(opened[0].session)
    expect(jobs[1].prompt).toContain('# 人が引き継いだあとの続き')
    expect(jobs[1].prompt).toContain('README は直しておいた')
    expect(jobs[1].prompt).toContain('ログも見て')
    expect(r.task().handover).toBeUndefined()
    expect(r.task().status).toBe('done')
    // マネージャーの確認にも、人が引き継いだことが渡る
    expect(r.task().direct?.some((d) => d.includes('ターミナルで') && d.includes('README は直しておいた'))).toBe(true)
    // 実行全体は、止めていない
    expect(r.dev.runner.stopped).toEqual([])
  })

  it('ターミナルを開けなくても、理由を出して待ち、「AI に戻す」で続けられる', async () => {
    const r = await rig('claude', ONE, 400, async () => {
      throw new Error('terminal_too_many')
    })
    await r.start()
    r.core.handle({ type: 'seat_handover', convId: r.convId, seatId: r.workerId })
    await until(() => r.task().handover?.error === 'terminal_too_many', 'error shown')
    r.core.handle({ type: 'seat_handback', convId: r.convId, seatId: r.workerId })
    await until(() => r.run().status === 'completed', 'done')
    expect(r.dev.runner.jobs).toHaveLength(2)
    expect(r.dev.runner.jobs[1].prompt).toContain('# 人が引き継いだあとの続き')
    expect(r.task().status).toBe('done')
  })

  it('引き継いでいるあいだに実行を止めたら、待つのをやめて、引き継ぎの印も外す', async () => {
    const r = await rig('codex', ONE, 400, record)
    await r.start()
    r.core.handle({ type: 'seat_handover', convId: r.convId, seatId: r.workerId })
    await until(() => !!r.task().handover, 'handed over')
    r.core.handle({ type: 'stop', convId: r.convId })
    await until(() => r.run().status !== 'running', 'stopped')
    expect(r.task().handover).toBeUndefined()
    expect(r.dev.runner.jobs).toHaveLength(1)
  })

  it('引き継ぐ口が無い画面（スマホ・サーバー）では、何もしない。引き継いでいない作業への「AI に戻す」も、何もしない', async () => {
    const r = await rig('codex', ONE, 200)
    await r.start()
    r.core.handle({ type: 'seat_handback', convId: r.convId, seatId: r.workerId, text: 'x' })
    r.core.handle({ type: 'seat_handover', convId: r.convId, seatId: r.workerId })
    await until(() => r.run().status === 'completed', 'done')
    expect(r.dev.runner.jobs).toHaveLength(1)
    expect(r.task().handover).toBeUndefined()
    expect(r.task().direct).toBeUndefined()
  })
})

describe('全体のタブで、マネージャーと話す（0.6.0・A）', () => {
  it('マネージャーが「作業者に伝える」を選ぶと、その席に渡り、記録は全体と席の両方に残る', async () => {
    const r = await rig('codex', ONE, 200)
    r.talk.answer = () => ({ action: 'tell', seat: r.workerId, text: '色は青で統一する', tasks: [], decision: '', reply: '実装係に伝えます' })
    await r.start()
    r.core.handle({ type: 'manager_message', convId: r.convId, text: '色は青で' })
    await until(() => r.run().status === 'completed', 'done')
    const talk = r.conv().entries.filter((e) => e.talk)
    expect(talk.map((e) => [e.seatId, e.content])).toEqual([
      [null, '色は青で'],
      [r.managerId, '実装係に伝えます'],
    ])
    const told = talkTo(r, r.workerId)
    expect(told).toHaveLength(1)
    expect(told[0]).toMatchObject({ seatId: r.managerId, content: '色は青で統一する', delivery: 'boundary' })
    expect(r.dev.runner.jobs.some((j) => j.prompt.includes('色は青で統一する'))).toBe(true)
  })

  it('計画を変えるときは、人の承認のあとで、まだ始まっていない作業だけを書き直す', async () => {
    const r = await rig('codex', TWO, 200)
    r.talk.answer = () => ({ action: 'plan', seat: '', text: '', tasks: [{ id: 'b', instruction: 'b を赤で作る', doneCriteria: '' }, { id: 'a', instruction: '動いている作業は変えない', doneCriteria: '' }], decision: '', reply: 'b を書き直します' })
    await r.start()
    r.core.handle({ type: 'manager_message', convId: r.convId, text: 'b は赤にして' })
    await until(() => !!r.run().amendAsk, 'ask')
    expect(r.run().amendAsk?.tasks).toEqual([{ id: 'b', instruction: 'b を赤で作る' }])
    r.core.handle({ type: 'amend_decide', convId: r.convId, runId: r.run().id, approve: true })
    await until(() => r.run().status === 'completed', 'done')
    expect(r.run().amendAsk).toBeUndefined()
    expect(r.run().plan!.tasks.map((t) => t.instruction)).toEqual(['a を作る', 'b を赤で作る'])
    expect(r.dev.runner.jobs.at(-1)?.prompt).toContain('b を赤で作る')
  })

  it('書き直しの承認を待っているあいだは、その作業を始めない。やめたら、元のまま始める（0.6.0 の試し）', async () => {
    const r = await rig('codex', TWO, 60)
    r.talk.answer = () => ({ action: 'plan', seat: '', text: '', tasks: [{ id: 'b', instruction: 'b を赤で作る', doneCriteria: '' }], decision: '', reply: 'b を書き直します' })
    await r.start()
    r.core.handle({ type: 'manager_message', convId: r.convId, text: 'b は赤にして' })
    await until(() => !!r.run().amendAsk, 'ask')
    // a が終わっても、b は、人の答えまで始まらない
    await until(() => r.task('a').status === 'done', 'a done')
    await tick(300)
    expect(r.task('b').status).toBe('waiting')
    expect(r.dev.runner.jobs.some((j) => j.prompt.includes('b を作る'))).toBe(false)
    expect(r.run().status).toBe('running')
    // 承認すると、書き直した指示で始まる
    r.core.handle({ type: 'amend_decide', convId: r.convId, runId: r.run().id, approve: true })
    await until(() => r.run().status === 'completed', 'done')
    expect(r.dev.runner.jobs.at(-1)?.prompt).toContain('b を赤で作る')

    // やめたとき：元の指示のまま始まる
    const s = await rig('codex', TWO, 60)
    s.talk.answer = r.talk.answer
    await s.start()
    s.core.handle({ type: 'manager_message', convId: s.convId, text: 'b は赤にして' })
    await until(() => !!s.run().amendAsk, 'ask 2')
    await until(() => s.task('a').status === 'done', 'a done 2')
    await tick(200)
    expect(s.task('b').status).toBe('waiting')
    s.core.handle({ type: 'amend_decide', convId: s.convId, runId: s.run().id, approve: false })
    await until(() => s.run().status === 'completed', 'done 2')
    expect(s.run().plan!.tasks[1].instruction).toBe('b を作る')
    expect(s.dev.runner.jobs.at(-1)?.prompt).toContain('b を作る')
  })

  it('決めたことが変わったら、作業ノートの「決めたこと」に、人の行として足す', async () => {
    const r = await rig('codex', ONE, 200)
    r.talk.answer = () => ({ action: 'note', seat: '', text: '', tasks: [], decision: '色は青で統一する', reply: 'ノートに書きます' })
    await r.start()
    r.core.handle({ type: 'manager_message', convId: r.convId, text: '色は青で統一して' })
    await until(() => (r.conv().note?.decisions ?? '').includes('色は青で統一する'), 'note')
    await until(() => r.run().status === 'completed', 'done')
  })

  it('答えの形がおかしければ、答えるだけにする（知らない席・始まった作業は、選ばせない）', () => {
    const plan: Plan = { tasks: [{ id: 'a', seatId: 'w', instruction: 'x', doneCriteria: '- テストが通る', dependsOn: [] }] }
    const board: TaskState[] = [{ taskId: 'a', status: 'working', attempts: 1, rejects: 0 }]
    expect(parseTalk(JSON.stringify({ action: 'tell', seat: 'nobody', text: 'x', reply: 'r' }), plan, board)).toEqual({ action: 'reply', reply: 'r' })
    expect(parseTalk(JSON.stringify({ action: 'plan', tasks: [{ id: 'a', instruction: 'y' }], reply: 'r' }), plan, board)).toEqual({ action: 'reply', reply: 'r' })
    expect(parseTalk('ただの文です', plan, board)).toEqual({ action: 'reply', reply: 'ただの文です' })
    expect(parseTalk(JSON.stringify({ action: 'tell', seat: 'w', text: '急いで', reply: '' }), plan, board)).toMatchObject({ action: 'tell', seatId: 'w', text: '急いで' })
    // 0.6.65：足す作業は、この計画の作業者の席だけ
    expect(parseTalk(JSON.stringify({ action: 'add', tasks: [{ id: '', seat: 'nobody', instruction: 'c', doneCriteria: '' }], reply: 'r' }), plan, board)).toEqual({ action: 'reply', reply: 'r' })
    expect(parseTalk(JSON.stringify({ action: 'add', tasks: [{ id: '', seat: 'w', instruction: 'c を作る', doneCriteria: '' }], reply: 'r' }), plan, board)).toEqual({
      action: 'add',
      tasks: [{ seatId: 'w', instruction: 'c を作る', doneCriteria: '' }],
      reply: 'r',
    })
  })
})

describe('割り込みで止めない・落とさない（0.6.65）', () => {
  it('新しい頼みごとは、いまの作業を止めずに、作業として足し、この実行の中で行う。報告にも、途中で頼まれたことを渡す', async () => {
    const r = await rig('codex', ONE, 200)
    r.talk.answer = () => ({ action: 'add', seat: '', text: '', tasks: [{ id: '', seat: r.workerId, instruction: 'c を作る', doneCriteria: 'c がある' }], decision: '', reply: 'c を足します' })
    await r.start()
    r.core.handle({ type: 'manager_message', convId: r.convId, text: 'c も作って' })
    await until(() => r.run().status === 'completed', () => JSON.stringify(r.run().board))
    const added = r.run().plan!.tasks.find((t) => t.id === 'add1')
    expect(added).toMatchObject({ seatId: r.workerId, instruction: 'c を作る', added: true, dependsOn: [] })
    expect(r.task('add1').status).toBe('done')
    // a は止めていない（1回で終わった）
    expect(r.task('a').attempts).toBe(1)
    expect(r.dev.runner.jobs.some((j) => j.prompt.includes('c を作る'))).toBe(true)
    const report = r.mock.requests.find((q) => all(q).includes('# 作業の途中で、人が伝えたこと'))
    expect(report && all(report)).toContain('1. c も作って')
  })

  it('マネージャーが別の話を考えているあいだに届いた話しかけも、捨てずに、順に渡す', async () => {
    const r = await rig('codex', ONE, 300)
    await r.start()
    r.core.handle({ type: 'manager_message', convId: r.convId, text: '一つ目' })
    r.core.handle({ type: 'manager_message', convId: r.convId, text: '二つ目' })
    r.core.handle({ type: 'manager_message', convId: r.convId, text: '三つ目' })
    await until(() => r.conv().entries.filter((e) => e.talk && e.seatId === r.managerId && e.status === 'done').length === 3, 'three answers')
    expect(r.conv().entries.filter((e) => e.talk && e.seatId === null).map((e) => e.content)).toEqual(['一つ目', '二つ目', '三つ目'])
    await until(() => r.run().status === 'completed', 'done')
  })

  it('話しかけを渡せる実行が、もう終わっていたら、「終わったら送る」に入れて、新しい依頼として送る', async () => {
    const r = await rig('codex', ONE, 60)
    await r.start()
    await until(() => r.run().status === 'completed', 'done')
    const runs = r.conv().runs.length
    r.core.handle({ type: 'manager_message', convId: r.convId, text: 'あとで d も' })
    // 取り込んでいない前の実行があるので、「取り込みますか？」を聞く（依頼は捨てない）
    await until(() => r.conv().askIntegrate?.text === 'あとで d も' || (r.conv().queued ?? []).some((q) => q.text === 'あとで d も'), 'kept')
    expect(r.conv().runs.length).toBe(runs)
  })
})
