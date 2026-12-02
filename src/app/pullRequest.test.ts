import { describe, expect, it } from 'vitest'
import { createMockProvider, type ChatRequest } from '../engine'
import { devAgents } from '../platform/devAgents'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore } from './core'
import type { McpPlatform, McpServerView } from './mcp'
import type { PrPrepared } from './platform'
import { fixRequest, githubServer, parseComments, parseCreated, parseState, parseStatus, prText } from './pullRequest'
import type { Conversation, PullRequest, RunRecord } from './types'

// 0.6.0（D）：PR にして見張る。本物の GitHub にも、本物の git にもさわらない（疑似の MCP と、疑似の送り出し）。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 800; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const server = (extra: Partial<McpServerView> = {}): McpServerView => ({
  id: 'gh',
  name: 'GitHub',
  enabled: true,
  kind: 'http',
  target: 'https://example.invalid/mcp',
  envNames: [],
  status: 'ready',
  tools: [
    { name: 'create_pull_request', description: '', readOnly: false, enabled: true },
    { name: 'pull_request_read', description: '', readOnly: true, enabled: true },
  ],
  rejected: [],
  ...extra,
})

const pr = (extra: Partial<PullRequest> = {}): PullRequest => ({ serverId: 'gh', owner: 'o', repo: 'r', branch: 'maic-x', base: 'main', head: 'abc', number: 7, pushes: 1, ci: 'pending', checks: [], comments: [], ...extra })

describe('PR：返事の読み方', () => {
  it('道具が2つともオンで、つながっているサーバーだけを使う', () => {
    expect(githubServer([server()])?.id).toBe('gh')
    expect(githubServer([server({ status: 'error' })])).toBeUndefined()
    expect(githubServer([server({ enabled: false })])).toBeUndefined()
    const off = server()
    off.tools[0] = { ...off.tools[0], enabled: false }
    expect(githubServer([off])).toBeUndefined()
    const changed = server()
    changed.tools[1] = { ...changed.tools[1], changed: true }
    expect(githubServer([changed])).toBeUndefined()
    expect(githubServer(undefined)).toBeUndefined()
  })

  it('作った PR の番号と URL を、いろいろな形から読む', () => {
    expect(parseCreated('{"number":12,"html_url":"https://github.com/o/r/pull/12"}')).toEqual({ number: 12, url: 'https://github.com/o/r/pull/12' })
    expect(parseCreated('{"url":"https://github.com/o/r/pull/3"}')).toEqual({ number: 3, url: 'https://github.com/o/r/pull/3' })
    expect(parseCreated('Created PR https://github.com/o/r/pull/9 for you')).toEqual({ number: 9, url: 'https://github.com/o/r/pull/9' })
    expect(parseCreated('なにもない')).toEqual({})
  })

  it('CI：失敗が1つでもあれば失敗、動いていれば待ち、全部通れば通った', () => {
    const fail = parseStatus(JSON.stringify({ state: 'pending', statuses: [{ context: 'test', state: 'failure', description: '2 failed' }], check_runs: [{ name: 'lint', status: 'completed', conclusion: 'success' }] }))
    expect(fail.ci).toBe('failure')
    expect(fail.checks).toEqual([
      { name: 'test', state: 'failure', description: '2 failed' },
      { name: 'lint', state: 'success' },
    ])
    expect(parseStatus(JSON.stringify({ check_runs: [{ name: 'a', status: 'in_progress' }] })).ci).toBe('pending')
    expect(parseStatus(JSON.stringify({ state: 'success', statuses: [{ context: 'a', state: 'success' }] })).ci).toBe('success')
    expect(parseStatus('壊れた返事').ci).toBe('unknown')
  })

  it('レビューのコメントと、PR の状態を読む', () => {
    const list = parseComments(JSON.stringify([{ id: 1, body: 'ここを直して', path: 'a.js', line: 3, user: { login: 'rev' } }, { id: 2, body: '' }]))
    expect(list).toEqual([{ id: '1', body: 'ここを直して', path: 'a.js', line: 3, user: 'rev' }])
    expect(parseComments(JSON.stringify({ comments: [{ id: 5, body: 'x', original_line: 9 }] }))[0]).toMatchObject({ id: '5', line: 9 })
    expect(parseState('{"state":"closed","merged":true}')).toBe('merged')
    expect(parseState('{"state":"closed"}')).toBe('closed')
    expect(parseState('{"state":"open"}')).toBe('open')
    expect(parseState('?')).toBeUndefined()
  })

  it('直してほしいこと：失敗したチェックと、まだ渡していないコメントだけ。外から来た文だと書く', () => {
    expect(fixRequest(pr({ checks: [{ name: 'test', state: 'success' }] }))).toBeUndefined()
    const ask = fixRequest(
      pr({
        checks: [
          { name: 'test', state: 'failure', description: 'CHANGELOG に書いていない' },
          { name: 'lint', state: 'success' },
        ],
        comments: [
          { id: 'c1', body: '古いコメント' },
          { id: 'c2', body: '名前を\n分かりやすく', path: 'calc.js', line: 4, user: 'rev' },
        ],
        asked: ['c1'],
      }),
    )
    expect(ask?.ids).toEqual(['c2'])
    expect(ask?.text).toContain('test：CHANGELOG に書いていない')
    expect(ask?.text).not.toContain('lint')
    expect(ask?.text).not.toContain('古いコメント')
    expect(ask?.text).toContain('calc.js:4（rev）：名前を 分かりやすく')
    expect(ask?.text).toContain('外から来た文')
    expect(ask?.text).toContain('送り直すのは、人がします')
  })

  it('題は、頼んだことの1行目（長ければ切る）。本文に作業の一覧', () => {
    const run = { id: 'r', plan: { tasks: [{ id: 't1', seatId: 's', instruction: '足し算を作る\n詳しく', doneCriteria: [], dependsOn: [] }] } } as unknown as RunRecord
    const { title, body } = prText(run, '電卓に引き算を足して')
    expect(title).toBe('電卓に引き算を足して')
    expect(body).toContain('- t1：足し算を作る')
    expect(prText(run, 'あ'.repeat(100)).title.length).toBe(69)
    expect(prText(run, '').title).toBe('MA Integrator の作業')
    expect(body).toContain('_MA Integrator（Multi AI Integrator）で作りました')
  })
})

// ---- 流れ：PR にする → CI が失敗 → 作業者に直してもらう → 送り直す → CI が通る ----

const sys = (req: ChatRequest): string => req.messages[0].content
const PLAN = JSON.stringify({ tasks: [{ id: 't1', seat: '実装係', instruction: '引き算を足す', doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: [] }] })

function fakeGithub(servers: McpServerView[] = [server()]) {
  const calls: { tool: string; args: Record<string, unknown> }[] = []
  let ci = 'failure'
  let merged = false
  const mcp: McpPlatform = {
    servers: async () => servers,
    onChanged: () => undefined,
    async call(_id, tool, args) {
      calls.push({ tool, args })
      if (tool === 'create_pull_request') return { content: JSON.stringify({ number: 4, html_url: 'https://github.example/o/r/pull/4' }), isError: false }
      if (args.method === 'get_status') return { content: JSON.stringify({ state: ci, statuses: [{ context: 'test', state: ci, description: ci === 'failure' ? 'CHANGELOG に書いていない' : 'ok' }] }), isError: false }
      if (args.method === 'get_review_comments') return { content: JSON.stringify([{ id: 11, body: '関数の名前を分かりやすく', path: 'calc.js', line: 2, user: { login: 'rev' } }]), isError: false }
      return { content: JSON.stringify(merged ? { state: 'closed', merged: true } : { state: 'open' }), isError: false }
    },
  }
  return { mcp, calls, pass: () => (ci = 'success'), merge: () => (merged = true) }
}

async function rig(servers?: McpServerView[]) {
  const mock = createMockProvider({
    delayMs: 1,
    respond: (req) => ({
      text: sys(req).includes('タスクに分け')
        ? PLAN
        : sys(req).includes('"findings"')
          ? '{"findings":[],"summary":"問題ありません"}'
          : sys(req).includes('"criteria"')
            ? JSON.stringify({ criteria: [1, 2, 3].map((index) => ({ index, met: true, evidence: 'ok' })), issues: [], summary: 'ok' })
            : '最終報告です',
      costUsd: 0.001,
    }),
  })
  const dev = devAgents({ delayMs: 1, registered: ['codex'] })
  const gh = fakeGithub(servers)
  const prCalls: string[] = []
  let pushes = 0
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      // 0.6.13：人が押す取り込みの流れを試すので、自動の取り込みは切る
      storage: memoryStorage({ settings: { autoIntegrate: false } }),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      agents: {
        ...dev.platform,
        pr: {
          async prepare(_convId, runId, taskIds): Promise<PrPrepared> {
            prCalls.push(`prepare ${taskIds.join(',')}`)
            return { ok: true, branch: `maic-${runId}`, base: 'main', head: `sha${pushes + 1}`, owner: 'o', repo: 'r', files: [] }
          },
          async push() {
            pushes++
            prCalls.push('push')
          },
        },
      },
      workspace: dev.workspace,
      mcp: gh.mcp,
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
  const run = (): RunRecord => conv().runs[conv().runs.length - 1]
  return { core, dev, gh, prCalls, conv, run, convId, workerId: worker.id }
}

describe('PR：流れ', () => {
  it('押したときだけ送り、PR を1つ作り、CI とコメントを見て、直してもらい、送り直す', async () => {
    const r = await rig()
    r.core.handle({ type: 'send', convId: r.convId, text: '電卓に引き算を足して' })
    await until(() => r.run()?.status === 'awaiting_approval', 'plan')
    r.core.handle({ type: 'plan_approve', convId: r.convId })
    await until(() => r.run().status === 'completed' || r.run().status === 'awaiting_decision', 'run')
    await until(() => r.run().integration?.status === 'pending', 'pending')
    // まだ何も送っていない
    expect(r.prCalls).toEqual([])
    expect(r.gh.calls).toEqual([])

    r.core.handle({ type: 'pr_push', convId: r.convId, runId: r.run().id })
    await until(() => r.run().integration?.status === 'pr', 'pr')
    expect(r.prCalls[0]).toMatch(/^prepare /)
    expect(r.prCalls[1]).toBe('push')
    const create = r.gh.calls.find((c) => c.tool === 'create_pull_request')
    expect(create?.args).toMatchObject({ owner: 'o', repo: 'r', head: `maic-${r.run().id}`, base: 'main', title: '電卓に引き算を足して' })
    expect(r.run().pr).toMatchObject({ number: 4, url: 'https://github.example/o/r/pull/4', pushes: 1, ci: 'pending' })
    // 作業用のコピーは残す（直してもらうため）
    expect(r.run().integration?.status).toBe('pr')

    r.core.handle({ type: 'pr_refresh', convId: r.convId, runId: r.run().id })
    await until(() => r.run().pr?.ci === 'failure', 'ci failure')
    expect(r.run().pr?.comments).toHaveLength(1)
    expect(fixRequest(r.run().pr!)?.ids).toEqual(['11'])

    r.core.handle({ type: 'pr_fix', convId: r.convId, runId: r.run().id, seatId: r.workerId })
    await until(() => r.run().pr?.fixing === true, 'fixing')
    expect(r.run().pr?.asked).toEqual(['11'])
    // 渡した文が、作業者への話しかけとして残る
    await until(() => r.conv().entries.some((e) => e.seatId === null && e.content.includes('CHANGELOG に書いていない')), 'message to worker')

    // 直したあと、送り直す（同じ PR に。作り直さない）
    r.gh.pass()
    await until(() => r.run().status !== 'running' && r.run().integration?.status === 'pr', 'idle')
    r.core.handle({ type: 'pr_push', convId: r.convId, runId: r.run().id })
    await until(() => r.run().pr?.pushes === 2, 'second push')
    expect(r.gh.calls.filter((c) => c.tool === 'create_pull_request')).toHaveLength(1)
    expect(r.run().pr?.fixing).toBe(false)
    r.core.handle({ type: 'pr_refresh', convId: r.convId, runId: r.run().id })
    await until(() => r.run().pr?.ci === 'success', 'ci success')
  })

  it('0.6.42：CI が失敗したら、自動で、決めた作業者に CI の失敗だけを渡して直してもらう（上限まで。送り直すのは人）', async () => {
    const r = await rig()
    r.core.handle({ type: 'send', convId: r.convId, text: '電卓に引き算を足して' })
    await until(() => r.run()?.status === 'awaiting_approval', 'plan')
    r.core.handle({ type: 'plan_approve', convId: r.convId })
    await until(() => r.run().status === 'completed' || r.run().status === 'awaiting_decision', 'run')
    await until(() => r.run().integration?.status === 'pending', 'pending')
    r.core.handle({ type: 'pr_push', convId: r.convId, runId: r.run().id })
    await until(() => r.run().integration?.status === 'pr', 'pr')
    // 知らない席・知らない上限は受け付けない（上限は既定の 2 回）
    r.core.handle({ type: 'pr_autofix', convId: r.convId, runId: r.run().id, seatId: 'nobody' })
    expect(r.run().pr?.autoFix).toBeUndefined()
    r.core.handle({ type: 'pr_autofix', convId: r.convId, runId: r.run().id, seatId: r.workerId, max: 99 })
    expect(r.run().pr?.autoFix).toEqual({ seatId: r.workerId, max: 2, used: 0 })
    // 見張りが CI の失敗を見つけたら、自動で頼む
    await until(() => r.run().pr?.fixing === true, 'auto fixing')
    expect(r.run().pr?.autoFix?.used).toBe(1)
    await until(() => r.conv().entries.some((e) => e.seatId === null && e.content.includes('CHANGELOG に書いていない')), 'message to worker')
    // レビューのコメントは渡さない（人が選んで渡す）
    expect(r.conv().entries.some((e) => e.seatId === null && e.content.includes('関数の名前を分かりやすく'))).toBe(false)
    expect(r.run().pr?.asked ?? []).toEqual([])
    // 直したあとも、送り直すのは人（自動では送らない）
    await until(() => r.run().status !== 'running', 'idle')
    expect(r.prCalls.filter((c) => c === 'push')).toHaveLength(1)
    // やめる
    r.core.handle({ type: 'pr_autofix', convId: r.convId, runId: r.run().id, seatId: null })
    expect(r.run().pr?.autoFix).toBeUndefined()
    // 0.6.42：PR がマージされたら、その会話を「片づけた」へ。送ると、ふだんの一覧に戻る
    expect(r.conv().shelf).toBeUndefined()
    r.gh.merge()
    r.core.handle({ type: 'pr_refresh', convId: r.convId, runId: r.run().id })
    await until(() => r.conv().shelf?.kind === 'done', 'settled')
    expect(r.conv().shelf?.auto).toBe('merged')
    expect(r.run().pr?.state).toBe('merged')
  })

  it('GitHub の MCP のサーバーが無ければ、送らずに理由を出す', async () => {
    const r = await rig([])
    r.core.handle({ type: 'send', convId: r.convId, text: '電卓に引き算を足して' })
    await until(() => r.run()?.status === 'awaiting_approval', 'plan')
    r.core.handle({ type: 'plan_approve', convId: r.convId })
    await until(() => r.run().integration?.status === 'pending', 'pending')
    r.core.handle({ type: 'pr_push', convId: r.convId, runId: r.run().id })
    await until(() => !!r.run().integration?.problem, 'problem')
    expect(r.run().integration?.problem?.detail).toContain('GitHub')
    expect(r.run().integration?.status).toBe('pending')
    expect(r.prCalls).toEqual([])
    expect(r.gh.calls).toEqual([])
  })
})
