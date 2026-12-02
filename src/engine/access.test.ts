import { describe, expect, it } from 'vitest'
import { createFakeAgentRunner, type FakeAgentOptions } from './agents'
import { ACCESS_DENIED_REASON, applyCheckpoint, executePlan, type CheckpointDecision, type CheckpointInbox, type TaskState } from './manager'
import { createMockProvider } from './mock'
import type { Plan, PlanTask } from './plan'
import { DEFAULT_MODE } from './presets'
import { agentAccessNote } from './prompts'
import { RunContext } from './runner'
import { accessNeeded, seatCard, taskAccess, type SeatToolInfo } from './team'
import { idGen, seat, userEntry } from './testUtil'
import type { ModeConfig, Seat } from './types'
import { accessRows, needRows, toggleRevoked } from '../app/managerView'
import { mcpPaid, mcpReach, mcpWrites, urlIsLocal, type McpServerView } from '../app/mcp'

// 0.5.1：エージェントの作業者のネットと MCP は、計画の承認で、その作業だけ許す。本物のエージェントは呼ばない

const agentSeat = (id: string, kind: string): Seat => ({ id, name: `作業者${id}`, providerId: 'agent', modelId: kind })
const m = seat('m', 'マネージャー')
const a = agentSeat('a', 'claude')
const cfg: ModeConfig = { ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm' }
const PASS = '{"criteria":[{"index":1,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
const task = (id: string, needs?: string[], over: Partial<PlanTask> = {}): PlanTask => ({ id, seatId: 'a', instruction: `${id} をする`, doneCriteria: 'テストが通る', dependsOn: [], ...(needs ? { needs } : {}), ...over })

/** 作業場所が「計画に任せる」のときの名刺：承認があれば、ネットと MCP（DB）を使える */
const planInfo: SeatToolInfo = { access: { network: true, mcp: ['DB'] } }

const run = async (plan: Plan, options: { info?: SeatToolInfo; fake?: FakeAgentOptions; board?: TaskState[] } = {}) => {
  const fake = createFakeAgentRunner(options.fake)
  const provider = createMockProvider({ delayMs: 1, respond: (req) => (req.messages[0].content.includes('"criteria"') ? PASS : '最終報告です') })
  const ctx = new RunContext({
    runId: 'r1',
    seats: [m, a],
    transcript: [userEntry('部品を足して')],
    resolveProvider: () => provider,
    budgetUsd: 10,
    newId: idGen(),
    agents: fake,
    seatTools: (s) => (s.providerId === 'agent' ? (options.info ?? planInfo) : {}),
  })
  const result = await executePlan(ctx, { plan, config: cfg, request: '部品を足して', board: options.board })
  return { ...result, fake }
}

describe('ネット・MCP は、計画の承認で、その作業だけ許す', () => {
  it('承認した計画で要るとした作業だけに渡す。ほかの作業には、渡さない', async () => {
    const r = await run({ tasks: [task('t1', ['files', 'network', 'mcp:DB']), task('t2', ['files'])] })
    expect(r.outcome).toBe('completed')
    const [t1, t2] = r.fake.jobs
    expect(t1.access).toEqual({ network: true, mcp: ['DB'] })
    expect(t1.prompt).toContain('ネット：使えます')
    expect(t1.prompt).toContain('DB')
    expect(t2.access).toBeUndefined()
    expect(t2.prompt).toContain('ネット：この作業では、使えません')
    expect(t2.prompt).toContain('MCP：この作業では、使えません')
  })

  it('人が外したもの（revoked）は、渡さない。承認の画面では「足りない」と出る', async () => {
    const plan: Plan = { tasks: [task('t1', ['network', 'mcp:DB'], { revoked: ['network'] })] }
    const r = await run(plan)
    expect(r.fake.jobs[0].access).toEqual({ network: false, mcp: ['DB'] })
    const card = seatCard(a, planInfo)
    const rows = needRows(plan.tasks[0], [card])
    expect(rows.find((x) => x.need === 'network')).toMatchObject({ ok: false, revoked: true })
    expect(rows.find((x) => x.need === 'mcp:DB')).toMatchObject({ ok: true })
    expect(toggleRevoked(plan.tasks[0], 'network', true)).toBeUndefined()
    expect(toggleRevoked(plan.tasks[0], 'mcp:DB', false)).toEqual(['network', 'mcp:DB'])
  })

  it('作業場所が「いつも断る」なら、名刺に無いので、計画に書いても渡さない（Rust 側でも断る）', async () => {
    const r = await run({ tasks: [task('t1', ['network', 'mcp:DB'])] }, { info: {} })
    expect(r.fake.jobs[0].access).toBeUndefined()
    expect(seatCard(a, {}).abilities).not.toContain('network')
  })

  it('許可は、その実行の計画にだけある。次の実行の計画には、持ち越さない', async () => {
    const first = await run({ tasks: [task('t1', ['network'])] })
    expect(first.fake.jobs[0].access?.network).toBe(true)
    const next = await run({ tasks: [task('t1', ['files'])] })
    expect(next.fake.jobs[0].access).toBeUndefined()
  })

  it('途中で要ると分かったら、勝手に許さない。止まって、人にたずねる。許すと、その作業だけで続ける', async () => {
    const plan: Plan = { tasks: [task('t1', ['files'])] }
    const first = await run(plan, { fake: { respond: (_job, i) => (i === 0 ? { text: '途中まで作りました。\nACCESS_NEEDED: network — npm から部品を入れるため' } : {}) } })
    expect(first.outcome).toBe('needs_decision')
    expect(first.fake.jobs[0].access).toBeUndefined()
    const state = first.board.find((s) => s.taskId === 't1')!
    expect(state).toMatchObject({ checkpoint: 'waiting', accessAsk: { needs: ['network'], reason: 'npm から部品を入れるため' } })
    // 許す：計画の needs に足して、同じ作業を、もう一度動かす
    const granted = applyCheckpoint(plan, first.board, { taskId: 't1', action: 'grant' })
    expect(granted.plan.tasks[0].needs).toEqual(['files', 'network'])
    expect(granted.board[0]).toMatchObject({ status: 'rejected', checkpoint: undefined, accessAsk: undefined })
    const second = await run(granted.plan, { board: granted.board })
    expect(second.outcome).toBe('completed')
    expect(second.fake.jobs[0].access).toEqual({ network: true, mcp: [] })
    // 許さない：計画は変えずに、使わずに続けさせる
    const denied = applyCheckpoint(plan, first.board, { taskId: 't1', action: 'deny' })
    expect(denied.plan.tasks[0].needs).toEqual(['files'])
    expect(denied.board[0].reason).toBe(ACCESS_DENIED_REASON)
  })

  it('名刺に無いもの（承認があっても使えないもの）を頼まれても、たずねない（ふつうの報告として扱う）', async () => {
    const r = await run({ tasks: [task('t1')] }, { info: {}, fake: { respond: () => ({ text: 'ACCESS_NEEDED: network — 調べたい' }) } })
    expect(r.outcome).toBe('completed')
    expect(r.board[0].accessAsk).toBeUndefined()
  })

  it('報告の読み方：許したものは、頼まれても数えない。形が違えば、読まない', () => {
    const none = { network: false, mcp: [] }
    expect(accessNeeded('ACCESS_NEEDED: network, mcp:DB — 表を読む', none)).toEqual({ needs: ['network', 'mcp:DB'], reason: '表を読む' })
    expect(accessNeeded('ACCESS_NEEDED: mcp:db — 表を読む', { network: false, mcp: ['DB'] })).toBeUndefined()
    expect(accessNeeded('ネットが要りました', none)).toBeUndefined()
    expect(taskAccess({ needs: ['network', 'mcp:DB', 'files'], revoked: ['mcp:DB'] }, seatCard(a, planInfo))).toEqual({ network: true, mcp: [] })
    expect(agentAccessNote({ network: false, mcp: ['DB'] })).toContain('外から来たデータ')
  })
})

describe('承認の画面の、ネット・MCP の行', () => {
  const server = (name: string, kind: 'stdio' | 'http', target: string, readOnly: boolean): McpServerView => ({
    id: name,
    name,
    enabled: true,
    kind,
    target,
    envNames: [],
    status: 'ready',
    tools: [{ name: 'x', description: '', readOnly, enabled: true }],
    rejected: [],
  })
  const servers = [
    server('DB', 'stdio', 'npx -y @bytebase/dbhub@1.6.1', false),
    server('ブラウザ', 'stdio', 'npx -y @playwright/mcp@0.0.84 --isolated', true),
    server('検索', 'stdio', 'npx -y @brave/brave-search-mcp-server@2.1.4', true),
  ]
  const info: SeatToolInfo = { access: { network: true, mcp: ['DB', 'ブラウザ', '検索'] } }

  it('書き込みのできる MCP・外のサイトを開くブラウザ・料金のかかるものを、見分ける', () => {
    const plan: Plan = { tasks: [task('t1', ['network', 'mcp:DB', 'mcp:ブラウザ', 'mcp:検索'])], cards: [seatCard(a, info)] }
    const rows = accessRows(plan.tasks[0], plan.cards, servers)
    expect(rows.map((r) => r.need)).toEqual(['network', 'mcp:DB', 'mcp:ブラウザ', 'mcp:検索'])
    expect(rows[1]).toMatchObject({ write: true, reach: 'local' })
    expect(rows[2]).toMatchObject({ write: false, reach: 'browser', outside: true })
    expect(rows[3]).toMatchObject({ reach: 'external', paid: true })
    // ネットを外すと、ブラウザは、この PC の中だけ。外のサービスは、使えない
    const local = accessRows({ ...plan.tasks[0], revoked: ['network'] }, plan.cards, servers)
    expect(local[2].outside).toBeUndefined()
    expect(local[3].blocked).toBe(true)
  })

  it('Rust の中継と同じ決まりで、この PC の中の URL を見分ける', () => {
    for (const ok of ['http://127.0.0.1:5173/', 'http://localhost:3000/x', 'http://[::1]:8080', 'http://app.localhost/', 'about:blank']) expect(urlIsLocal(ok), ok).toBe(true)
    for (const bad of ['https://example.com', 'http://localhost@evil.example/', 'http://127.0.0.1.evil.example/', 'file:///etc/passwd']) expect(urlIsLocal(bad), bad).toBe(false)
    expect(mcpReach({ kind: 'http', target: 'https://mcp.context7.com/mcp' })).toBe('external')
    expect(mcpReach({ kind: 'http', target: 'http://127.0.0.1:9000/mcp' })).toBe('local')
    expect(mcpReach({ kind: 'stdio', target: 'npx -y chrome-devtools-mcp@1.12.0' })).toBe('browser')
    expect(mcpPaid({ target: 'https://mcp.firecrawl.dev/v2/mcp' })).toBe(true)
    expect(mcpWrites({ tools: [{ name: 'q', description: '', readOnly: true, enabled: true }] })).toBe(false)
  })
})

describe('書き換わった台本と、この作業場所の秘密（0.5.4）', () => {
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
  const runWith = async (answer: 'secrets_ok' | 'secrets_skip') => {
    const box = inbox()
    const retests: string[] = []
    const fake = createFakeAgentRunner({ respond: () => ({ testPassed: false, secretsHeld: ['package.json'] }) })
    const agents = { ...fake, run: fake.run.bind(fake), stop: fake.stop.bind(fake), retest: async (_runId: string, key: string) => (retests.push(key), { command: 'npm test', passed: true, exitCode: 0, timedOut: false, output: 'all tests passed' }) }
    const reviews: string[] = []
    const provider = createMockProvider({
      delayMs: 1,
      respond: (req) => {
        const text = String(req.messages[req.messages.length - 1].content)
        if (req.messages[0].content.includes('"criteria"')) reviews.push(text)
        return req.messages[0].content.includes('"criteria"') ? PASS : '最終報告です'
      },
    })
    let asked: TaskState | undefined
    const ctx = new RunContext({ runId: 'r1', seats: [m, a], transcript: [userEntry('部品を足して')], resolveProvider: () => provider, budgetUsd: 10, newId: idGen(), agents, seatTools: () => ({}) })
    const result = await executePlan(ctx, {
      plan: { tasks: [task('t1')] },
      config: cfg,
      request: '部品を足して',
      checkpoints: box,
      onBoard: (b) => {
        const s = b.find((x) => x.taskId === 't1')
        if (s?.secretsAsk && !asked) {
          asked = s
          setTimeout(() => box.send({ taskId: 't1', action: answer }), 5)
        }
      },
    })
    return { result, asked, retests, reviews }
  }

  it('確認の前に止まって、一覧を見せる。OK なら、テストだけをやり直して、その結果で確かめる', async () => {
    const r = await runWith('secrets_ok')
    expect(r.asked).toMatchObject({ status: 'reviewing', secretsAsk: ['package.json'] })
    expect(r.retests).toEqual(['t1'])
    expect(r.result.outcome).toBe('completed')
    expect(r.result.board[0].secretsAsk).toBeUndefined()
    expect(r.result.board[0].agent?.test?.passed).toBe(true)
  })

  it('渡さないなら、テストをやり直さずに、そのまま確かめる', async () => {
    const r = await runWith('secrets_skip')
    expect(r.asked?.secretsAsk).toEqual(['package.json'])
    expect(r.retests).toEqual([])
    expect(r.result.board[0].agent?.test?.passed).toBe(false)
  })
})
