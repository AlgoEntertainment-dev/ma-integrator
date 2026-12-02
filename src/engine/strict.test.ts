import { describe, expect, it } from 'vitest'
import { createFakeAgentRunner, type FakeAgentOptions } from './agents'
import { executePlan, planWithManager, type TaskState } from './manager'
import { createMockProvider, type MockReply } from './mock'
import type { Plan } from './plan'
import { DEFAULT_MODE } from './presets'
import { isTestFile, reviewInstruction, testFilesNote } from './prompts'
import { RunContext, type RunContextOptions } from './runner'
import { idGen, seat, userEntry } from './testUtil'
import type { ChatRequest, ModeConfig, Provider, Seat } from './types'

// マネージャー型の「確認を厳しく」：条件を1つずつ判定する。1つでも満たしていなければ、差し戻す。
// わざと、条件を満たさない成果物を出させて、差し戻されることを確かめる。

const m = seat('m', 'マネージャー')
const w = seat('w', '執筆係')
const cfg = (over: Partial<ModeConfig> = {}): ModeConfig => ({ ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm', ...over })

const CRITERIA = ['見出しが、3つある', '各見出しの下に、本文が1段落ある', '最後に、まとめの段落がある']
const plan: Plan = { tasks: [{ id: 't1', seatId: 'w', instruction: '紹介記事を書く', doneCriteria: CRITERIA.map((c) => `- ${c}`).join('\n'), dependsOn: [] }] }

const sys = (req: ChatRequest): string => req.messages[0].content
const isReview = (req: ChatRequest): boolean => sys(req).includes('"criteria"')
const isReport = (req: ChatRequest): boolean => sys(req).includes('最終報告')
const verdict = (met: boolean[], issues: { severity: 'major' | 'minor'; note: string }[] = [], evidence = (i: number, ok: boolean): string => (ok ? `条件${i + 1}は、成果物で確かめた` : `条件${i + 1}が、成果物に無い`)): string =>
  JSON.stringify({ criteria: met.map((ok, i) => ({ index: i + 1, met: ok, evidence: evidence(i, ok) })), issues, summary: met.every(Boolean) ? '全部満たしている' : '直してください' })

/** 作業者は、1回目は「まとめ」の無い成果物（わざと、条件3を満たさない）、差し戻されたら、まとめを足す */
const TRAP = '# 見出し1\n本文\n# 見出し2\n本文\n# 見出し3\n本文'
const FIXED = `${TRAP}\n\nまとめ：以上です。`

function setup(review: (req: ChatRequest, n: number) => MockReply | string, config = cfg(), over: Partial<RunContextOptions> = {}) {
  let reviews = 0
  const provider = createMockProvider({
    delayMs: 1,
    respond: (req) => {
      if (isReview(req)) return review(req, ++reviews)
      if (isReport(req)) return '## まとめ\n- できました'
      return req.messages.some((x) => x.content.startsWith('# 差し戻し')) ? FIXED : TRAP
    },
  })
  const boards: TaskState[][] = []
  const ctx = new RunContext({ runId: 'r1', seats: [m, w], transcript: [userEntry('紹介記事を書いて。最後に、まとめを付けて')], resolveProvider: () => provider, budgetUsd: 10, newId: idGen(), ...over })
  const run = (): ReturnType<typeof executePlan> => executePlan(ctx, { plan, config, request: '紹介記事を書いて。最後に、まとめを付けて', onBoard: (b) => boards.push(b) })
  return { provider, boards, run }
}

/** 成果物を見て、正直に判定する確認役（まとめがあるかを、成果物の文で見る） */
const honest = (req: ChatRequest): string => verdict([true, true, req.messages[1].content.includes('まとめ：')])

describe('条件を1つずつ判定して、1つでも満たしていなければ、差し戻す', () => {
  it('わざと条件を満たさない成果物（まとめが無い）は、差し戻される。作業者は、どの条件が・なぜ、を受け取って、直す', async () => {
    const s = setup(honest)
    const { outcome, board } = await s.run()
    expect(outcome).toBe('completed')
    expect(board[0]).toMatchObject({ status: 'done', attempts: 2, rejects: 1 })
    expect(board[0].forced).toBeUndefined()
    // 差し戻しのときの作業ボード：条件ごとの判定と、根拠
    const rejected = s.boards.find((b) => b[0].status === 'rejected')![0]
    expect(rejected.verdicts).toEqual([
      { met: true, evidence: '条件1は、成果物で確かめた' },
      { met: true, evidence: '条件2は、成果物で確かめた' },
      { met: false, evidence: '条件3が、成果物に無い' },
    ])
    expect(rejected.reason).toContain('満たしていない条件：\n- 条件3「最後に、まとめの段落がある」：条件3が、成果物に無い')
    // 作業者への差し戻しに、その理由が入っている
    const redo = s.provider.requests.filter((r) => !isReview(r) && !isReport(r))[1]
    expect(redo.messages.at(-1)!.content).toContain('条件3「最後に、まとめの段落がある」')
    // 直したあとは、全部満たしている
    expect(board[0].verdicts!.every((v) => v.met)).toBe(true)
  })

  it('確認には、番号つきの条件と、ユーザーの元の依頼が渡る。確認役には「言葉ではなく、成果物そのものを根拠に」と伝える', async () => {
    const s = setup(honest)
    await s.run()
    const review = s.provider.requests.find(isReview)!
    expect(review.messages[1].content).toContain('# ユーザーの元の依頼\n紹介記事を書いて。最後に、まとめを付けて')
    expect(review.messages[1].content).toContain('## 完成の条件（番号で答える）\n1. 見出しが、3つある\n2. 各見出しの下に、本文が1段落ある\n3. 最後に、まとめの段落がある')
    expect(sys(review)).toContain('作業者の「やりました」「確認しました」という言葉は、根拠にしません')
    expect(sys(review)).toContain('確かめられない条件は、met を false')
    // 合否そのものは、言わせない（アプリが決める）
    expect(sys(review)).not.toContain('"pass"')
  })

  it('確かめられない条件（判定が無い・根拠が無い）は、満たしていない扱いで、差し戻す', async () => {
    // 1回目：条件3の判定を、書かない。2回目：条件2を「満たしている」と言うが、根拠が空。3回目：ちゃんと判定する
    const s = setup((_req, n) => (n === 1 ? verdict([true, true]) : n === 2 ? verdict([true, true, true], [], (i) => (i === 1 ? '' : '確かめた')) : verdict([true, true, true])))
    const { board } = await s.run()
    expect(board[0]).toMatchObject({ status: 'done', rejects: 2 })
    const rejections = s.boards.filter((b, i) => b[0].status === 'rejected' && s.boards[i - 1]?.[0].status !== 'rejected').map((b) => b[0])
    expect(rejections[0].verdicts![2]).toEqual({ met: false, evidence: '' })
    expect(rejections[0].reason).toContain('条件3「最後に、まとめの段落がある」：成果物から、確かめられませんでした')
    expect(rejections[1].verdicts![1].met).toBe(false)
  })

  it('確認役が「合格」と言い張っても、条件が満たされていなければ、不合格', async () => {
    const s = setup((_req, n) => (n === 1 ? JSON.stringify({ pass: true, criteria: [{ index: 1, met: true, evidence: 'ある' }, { index: 2, met: true, evidence: 'ある' }, { index: 3, met: false, evidence: 'まとめが無い' }], issues: [], summary: '合格でよいと思います' }) : verdict([true, true, true])))
    const { board } = await s.run()
    expect(board[0].rejects).toBe(1)
  })

  it('差し戻しの上限は、いままでどおり：上限に達したら、不合格のまま採用して、その旨を残す', async () => {
    const s = setup(() => verdict([true, false, true]), cfg({ maxRejects: 1 }))
    const { outcome, board } = await s.run()
    expect(outcome).toBe('completed')
    expect(board[0]).toMatchObject({ status: 'done', forced: true, rejects: 1, attempts: 2 })
    expect(board[0].verdicts![1].met).toBe(false)
  })
})

describe('元の依頼に照らした問題と、厳しさ', () => {
  const minor = [{ severity: 'minor' as const, note: '見出しの言い回しが、固い' }]
  const major = [{ severity: 'major' as const, note: '依頼にある「価格」の説明が、抜けている' }]

  it('ふつう：重大な問題があれば、条件が全部満たされていても、差し戻す。小さな問題は、記録だけ', async () => {
    const withMajor = setup((_req, n) => (n === 1 ? verdict([true, true, true], major) : verdict([true, true, true])))
    const a = await withMajor.run()
    expect(a.board[0].rejects).toBe(1)
    const rejected = withMajor.boards.find((b) => b[0].status === 'rejected')![0]
    expect(rejected.reason).toContain('元の依頼に照らした問題：\n- （重大）依頼にある「価格」の説明が、抜けている')

    const withMinor = setup(() => verdict([true, true, true], minor))
    const b = await withMinor.run()
    expect(b.board[0]).toMatchObject({ status: 'done', rejects: 0, issues: minor })
  })

  it('厳しめ：小さな問題が1つでもあれば、差し戻す。甘め：条件だけで決める（重大な問題があっても、通す）', async () => {
    const strict = setup((_req, n) => (n === 1 ? verdict([true, true, true], minor) : verdict([true, true, true])), cfg({ strictness: 'strict' }))
    expect((await strict.run()).board[0].rejects).toBe(1)
    expect(sys(strict.provider.requests.find(isReview)!)).toContain('小さな問題も、見逃さずに')

    const lenient = setup(() => verdict([true, true, true], major), cfg({ strictness: 'lenient' }))
    expect((await lenient.run()).board[0]).toMatchObject({ status: 'done', rejects: 0, issues: major })
    // 甘めでも、条件が満たされていなければ、差し戻す
    const lenientUnmet = setup((_req, n) => (n === 1 ? verdict([true, true, false]) : verdict([true, true, true])), cfg({ strictness: 'lenient' }))
    expect((await lenientUnmet.run()).board[0].rejects).toBe(1)
  })

  it('確認の指示は、厳しさで変わる', () => {
    expect(reviewInstruction('lenient')).toContain('合否は、完成の条件だけで決まります')
    expect(reviewInstruction('normal')).toContain('重大な問題（major）が1つでもあれば、不合格')
    expect(reviewInstruction()).toBe(reviewInstruction('normal'))
    expect(reviewInstruction('strict')).toContain('major でも minor でも')
  })
})

describe('コーディングエージェント：テストの結果を、判定の材料にする', () => {
  const agent: Seat = { id: 'a', name: '実装係', providerId: 'agent', modelId: 'claude' }
  const agentPlan: Plan = { tasks: [{ id: 't1', seatId: 'a', instruction: '検索を実装する', doneCriteria: '- 検索の関数がある\n- テストが通る\n- 余計な変更が無い', dependsOn: [] }] }

  async function runAgent(fake: FakeAgentOptions, config = cfg(), review: (n: number) => string = () => verdict([true, true, true])) {
    let reviews = 0
    const provider: Provider = createMockProvider({ delayMs: 1, respond: (req) => (isReview(req) ? review(++reviews) : '最終報告です') })
    const boards: TaskState[][] = []
    const ctx = new RunContext({ runId: 'r1', seats: [m, agent], transcript: [userEntry('検索の機能を足して')], resolveProvider: () => provider, budgetUsd: 10, newId: idGen(), agents: createFakeAgentRunner(fake) })
    const result = await executePlan(ctx, { plan: agentPlan, config, request: '検索の機能を足して', onBoard: (b) => boards.push(b) })
    return { ...result, boards, provider: provider as ReturnType<typeof createMockProvider> }
  }

  it('アプリが動かしたテストが落ちていれば、確認役が「全部満たしている」と言っても、差し戻す', async () => {
    // 1回目の作業は、テストが落ちる。差し戻しのあとは、通る
    const r = await runAgent({ respond: (_job, index) => ({ files: { 'search.ts': 'export const search = 1' }, testPassed: index > 0 }) })
    expect(r.outcome).toBe('completed')
    expect(r.board[0]).toMatchObject({ status: 'done', rejects: 1, attempts: 2 })
    const rejected = r.boards.find((b) => b[0].status === 'rejected')![0]
    expect(rejected.issues![0]).toMatchObject({ severity: 'major' })
    expect(rejected.reason).toContain('テストが通っていません（npm test）')
    // 確認には、テストの結果が、成果物と一緒に渡っている
    expect(r.provider.requests.find(isReview)!.messages[1].content).toContain('## テストの結果')
  })

  it('エージェントが、テストのファイルを書き換えたら、確認役に知らせる（テストのほうを弱めていないかを、見てもらう）', async () => {
    const touched = await runAgent({ respond: () => ({ files: { 'src/search.ts': 'export const search = 1', 'test/search.test.ts': 'it.skip("x")' }, testPassed: true }) })
    const brief = touched.provider.requests.find(isReview)!.messages[1].content
    expect(brief).toContain('## 注意：テストのファイルが、書き換えられています\n- test/search.test.ts')
    expect(brief).toContain('テストのほうを弱めていないか')
    // テストのファイルに触っていなければ、出さない
    const clean = await runAgent({ respond: () => ({ files: { 'src/search.ts': 'x' }, testPassed: true }) })
    expect(clean.provider.requests.find(isReview)!.messages[1].content).not.toContain('テストのファイルが、書き換えられています')
    expect(testFilesNote(['src/a.ts', 'README.md'])).toBe('')
    expect(['test/a.js', 'src/__tests__/b.tsx', 'pkg/foo_test.go', 'spec/x_spec.rb', 'a.spec.ts', 'tests/test_x.py', 'app/test_y.py'].every(isTestFile)).toBe(true)
    expect(['src/latest.ts', 'contest/a.ts', 'src/testing.md', 'protest.go'].some(isTestFile)).toBe(false)
  })

  it('「甘め」のときは、テストの扱いも、確認役の判定に任せる', async () => {
    const r = await runAgent({ respond: () => ({ files: { 'search.ts': 'x' }, testPassed: false }) }, cfg({ strictness: 'lenient' }))
    expect(r.board[0]).toMatchObject({ status: 'done', rejects: 0 })
  })
})

describe('計画：完成の条件は、確かめられる箇条書き3〜5個。足りなければ、出し直させる', () => {
  const task = (doneCriteria: unknown): string => JSON.stringify({ tasks: [{ id: 't1', seat: '執筆係', instruction: '記事を書く', doneCriteria, dependsOn: [], attachments: [] }] })
  const planCtx = (provider: Provider): RunContext => new RunContext({ runId: 'r1', seats: [m, w], transcript: [userEntry('記事を書いて')], resolveProvider: () => provider, budgetUsd: 10, newId: idGen() })

  it('条件が1つしか無い計画は、理由を伝えて、1回だけ出し直させる', async () => {
    const replies = [task(['よく書けていること']), task(CRITERIA)]
    let n = 0
    const provider = createMockProvider({ respond: () => replies[n++] })
    const r = await planWithManager(planCtx(provider), cfg())
    expect(r.ok && r.plan.tasks[0].doneCriteria).toBe(CRITERIA.map((c) => `- ${c}`).join('\n'))
    expect(provider.requests).toHaveLength(2)
    expect(provider.requests[1].messages.at(-1)!.content).toContain('3〜5個の箇条書き')
    // 計画の指示に、「確かめられる書き方」の決まりが入っている
    expect(sys(provider.requests[0])).toContain('doneCriteria（完成の条件）は、タスクごとに、3〜5個の箇条書き')
    expect(sys(provider.requests[0])).toContain('人によって判定が変わる書き方は、しないでください')
  })

  it('出し直しても足りなければ、計画は、失敗にする（作業は、始めない）', async () => {
    const provider = createMockProvider({ respond: () => task(['a', 'b']) })
    const r = await planWithManager(planCtx(provider), cfg())
    expect(r).toMatchObject({ ok: false, outcome: 'failed', error: { code: 'bad_criteria', detail: 't1' } })
  })
})

describe('依頼を分けたとき：ほかのタスクの受け持ちを、このタスクの抜けにしない', () => {
  it('確認には、ほかのタスク（別の作業者の受け持ち）を添え、対象ではないと伝える', async () => {
    const two: Plan = {
      tasks: [
        { id: 't1', seatId: 'w', instruction: '紹介記事を書く', doneCriteria: plan.tasks[0].doneCriteria, dependsOn: [] },
        { id: 't2', seatId: 'w', instruction: '料金の表を作る', doneCriteria: '- 表が1つある\n- 列が3つある\n- 行が2つ以上ある', dependsOn: [] },
      ],
    }
    const provider = createMockProvider({ delayMs: 1, respond: (req) => (isReview(req) ? verdict([true, true, true]) : isReport(req) ? '## まとめ' : FIXED) })
    const ctx = new RunContext({ runId: 'r1', seats: [m, w], transcript: [userEntry('紹介記事と、料金の表を作って')], resolveProvider: () => provider, budgetUsd: 10, newId: idGen() })
    const r = await executePlan(ctx, { plan: two, config: cfg(), request: '紹介記事と、料金の表を作って' })
    expect(r.outcome).toBe('completed')
    const briefs = provider.requests.filter(isReview).map((req) => req.messages[1].content)
    const t1 = briefs.find((b) => b.includes('# タスク t1'))!
    expect(t1).toContain('# ほかのタスク（別の作業者が受け持つ。この確認の対象ではありません）\n- t2：料金の表を作る')
    expect(briefs.find((b) => b.includes('# タスク t2'))).toContain('- t1：紹介記事を書く')
    expect(sys(provider.requests.find(isReview)!)).toContain('この成果物に無くても、問題にしません')
    // タスクが1つだけなら、添えない
    const single = setup(honest)
    await single.run()
    expect(single.provider.requests.find(isReview)!.messages[1].content).not.toContain('# ほかのタスク')
  })
})
