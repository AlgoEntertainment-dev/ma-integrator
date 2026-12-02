import { describe, expect, it } from 'vitest'
import { createMockProvider } from './mock'
import { applyModeChange, buildSteps, countCalls, DEFAULT_MODE, resolveMode, summarizerAllowed, validateRun } from './presets'
import { runSteps, type RunContextOptions } from './runner'
import { idGen, seat, userEntry } from './testUtil'
import type { ChatRequest, Entry, ModeConfig, Provider } from './types'

const a = seat('a', 'アルファ', 'Aの役割')
const b = seat('b', 'ベータ')
const c = seat('c', 'ガンマ')
const a2 = seat('a2', 'アルファ2')

const mode = (over: Partial<ModeConfig> = {}): ModeConfig => ({ ...DEFAULT_MODE, ...over })

const opts = (provider: Provider, over: Partial<RunContextOptions> = {}): RunContextOptions => ({
  runId: 'r1',
  seats: [a, b, c],
  transcript: [userEntry('質問1')],
  resolveProvider: () => provider,
  budgetUsd: 10,
  newId: idGen(),
  ...over,
})

/** 要求がどの席あてかを、system に書かれた表示名から判定する */
const seatOf = (req: ChatRequest): string => /あなたの表示名は「(.+?)」/.exec(req.messages[0].content)?.[1] ?? '?'
const body = (req: ChatRequest): string => JSON.stringify(req.messages.slice(1))
const replies = (t: Entry[]): Entry[] => t.filter((e) => e.seatId !== null)

describe('モードの決定', () => {
  it('チェックなし：席が1つなら1対1、2つ以上なら並列', () => {
    expect(resolveMode(mode(), 1)).toBe('single')
    expect(resolveMode(mode(), 2)).toBe('parallel')
    expect(resolveMode(mode({ parallel: true }), 3)).toBe('parallel')
    expect(resolveMode(mode({ parallel: true }), 1)).toBe('single')
  })

  it('まとめ役は並列と議論でだけ使える', () => {
    expect(summarizerAllowed('parallel')).toBe(true)
    expect(summarizerAllowed('debate')).toBe(true)
    expect(summarizerAllowed('parallel_debate')).toBe(true)
    expect(summarizerAllowed('single')).toBe(false)
    expect(summarizerAllowed('pipeline')).toBe(false)
    expect(summarizerAllowed('manager')).toBe(false)
  })

  it('設定を変えるとき、ラウンド数と差し戻し回数を上限に丸める', () => {
    expect(applyModeChange(mode(), { rounds: 99 }).rounds).toBe(5)
    expect(applyModeChange(mode(), { maxRejects: 500 }).maxRejects).toBe(99)
    expect(applyModeChange(mode(), { maxRejects: -1 }).maxRejects).toBe(-1)
  })
})

describe('並列', () => {
  it('全席が同時に答える1ステップになる。呼び出しは席の数', () => {
    const steps = buildSteps(mode({ parallel: true }), [a, b, c])
    expect(steps).toHaveLength(1)
    expect(steps[0]).toMatchObject({ seatIds: ['a', 'b', 'c'], order: 'concurrent', context: { view: 'own' } })
    expect(countCalls(mode({ parallel: true }), [a, b, c])).toEqual({ min: 3, max: 3 })
  })

  it('各席は同時に呼ばれ、互いの回答を見ない', async () => {
    const p = createMockProvider({ respond: (req) => `${seatOf(req)}の回答`, delayMs: 1 })
    const r = await runSteps(buildSteps(mode(), [a, b, c]), opts(p))
    expect(p.maxConcurrent).toBe(3)
    for (const req of p.requests) expect(body(req)).not.toContain('の回答')
    expect(replies(r.transcript).every((e) => e.concurrent)).toBe(true)
  })

  it('次のターンでも、各席は自分の過去の回答だけを見る', async () => {
    const p = createMockProvider({ respond: (req) => `${seatOf(req)}の回答`, delayMs: 1 })
    const first = await runSteps(buildSteps(mode(), [a, b, c]), opts(p))
    p.requests.length = 0
    await runSteps(
      buildSteps(mode(), [a, b, c]),
      opts(p, { runId: 'r2', transcript: [...first.transcript, userEntry('質問2', 'r2')] }),
    )
    for (const req of p.requests) {
      const me = seatOf(req)
      expect(req.messages.slice(1).map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
      expect(req.messages[2].content).toBe(`${me}の回答`)
      for (const other of ['アルファ', 'ベータ', 'ガンマ'].filter((n) => n !== me)) {
        expect(body(req)).not.toContain(`${other}の回答`)
      }
    }
  })

  it('途中で足した席は、ユーザーの発言だけを受け取る', async () => {
    const p = createMockProvider({ respond: (req) => `${seatOf(req)}の回答`, delayMs: 1 })
    const first = await runSteps(buildSteps(mode(), [a, b]), opts(p, { seats: [a, b] }))
    p.requests.length = 0
    await runSteps(
      buildSteps(mode(), [a, b, c]),
      opts(p, { runId: 'r2', transcript: [...first.transcript, userEntry('質問2', 'r2')] }),
    )
    const forC = p.requests.find((req) => seatOf(req) === 'ガンマ')!
    expect(forC.messages.slice(1)).toEqual([{ role: 'user', content: '[ユーザー]\n質問1\n\n[ユーザー]\n質問2' }])
  })
})

describe('まとめ役', () => {
  const cfg = mode({ parallel: true, summarizerSeatId: 'b' })

  it('最後に、指定した席のまとめのステップが1つ足される', () => {
    const steps = buildSteps(cfg, [a, b, c])
    expect(steps).toHaveLength(2)
    expect(steps[1]).toMatchObject({ seatIds: ['b'], kind: 'summary', context: { view: 'all' } })
    expect(countCalls(cfg, [a, b, c])).toEqual({ min: 4, max: 4 })
  })

  it('まとめ役は全員の発言を読み、指示は system に入り、最後は user で終わる', async () => {
    const p = createMockProvider({ respond: (req, i) => (i < 3 ? `${seatOf(req)}の回答` : '最終回答'), delayMs: 1 })
    const r = await runSteps(buildSteps(cfg, [a, b, c]), opts(p))
    const req = p.requests[3]
    expect(seatOf(req)).toBe('ベータ')
    expect(req.messages[0].content).toContain('まとめ役')
    expect(body(req)).toContain('[アルファ]\\nアルファの回答')
    expect(body(req)).toContain('[ガンマ]\\nガンマの回答')
    expect(req.messages.some((m) => m.role === 'assistant' && m.content === 'ベータの回答')).toBe(true)
    expect(req.messages[req.messages.length - 1].role).toBe('user')
    expect(req.messages[req.messages.length - 1].content).toContain('[進行]')
    const last = r.transcript[r.transcript.length - 1]
    expect(last).toMatchObject({ kind: 'summary', seatId: 'b', content: '最終回答' })
    expect(last.concurrent).toBeUndefined()
  })

  it('席が1つ（1対1）のとき、まとめ役の指定は無視する', () => {
    expect(buildSteps(mode({ summarizerSeatId: 'a' }), [a])).toHaveLength(1)
  })

  it('指定した席がもう無いとき、まとめのステップは作らない', () => {
    expect(buildSteps(mode({ summarizerSeatId: 'zzz' }), [a, b])).toHaveLength(1)
  })

  it('予算を超えたら、まとめを呼ばずに止める', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'x', costUsd: 0.2 }), delayMs: 1 })
    const r = await runSteps(buildSteps(cfg, [a, b, c]), opts(p, { budgetUsd: 0.5 }))
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.calls).toBe(3)
    expect(r.transcript.some((e) => e.kind === 'summary')).toBe(false)
  })
})

describe('議論', () => {
  const cfg = mode({ debate: true, rounds: 2 })

  it('議論にチェックすると議論、並列もあれば並列＋議論になる', () => {
    expect(resolveMode(cfg, 3)).toBe('debate')
    expect(resolveMode(mode({ debate: true, parallel: true }), 3)).toBe('parallel_debate')
  })

  it('議論と役割分担は同時に選べない（あとから選んだほうが残る）', () => {
    const withRoles = mode({ roles: 'pipeline' })
    expect(applyModeChange(withRoles, { debate: true })).toMatchObject({ debate: true, roles: 'off' })
    expect(applyModeChange(cfg, { roles: 'manager' })).toMatchObject({ debate: false, roles: 'manager' })
    expect(applyModeChange(cfg, { roles: 'off' })).toMatchObject({ debate: true, roles: 'off' })
  })

  it('議論には席が2つ以上必要', () => {
    expect(validateRun(cfg, [a])).toBe('debate_needs_two_seats')
    expect(validateRun(mode({ debate: true, parallel: true }), [a])).toBe('debate_needs_two_seats')
    expect(validateRun(cfg, [a, a2])).toBeNull()
  })

  it('ラウンドごとに、全席が順番に発言するステップになる', () => {
    const steps = buildSteps(cfg, [a, b, c])
    expect(steps.map((s) => [s.round, s.order, s.seatIds.join('')])).toEqual([
      [1, 'sequential', 'abc'],
      [2, 'sequential', 'abc'],
    ])
    expect(steps.every((s) => s.context.type === 'transcript' && s.context.view === 'all')).toBe(true)
    expect(countCalls(cfg, [a, b, c])).toEqual({ min: 6, max: 6 })
    expect(countCalls(mode({ debate: true, rounds: 3, summarizerSeatId: 'a' }), [a, b])).toEqual({ min: 7, max: 7 })
  })

  it('ラウンド数は上限（5）までに丸める', () => {
    expect(buildSteps(mode({ debate: true, rounds: 99 }), [a, b])).toHaveLength(5)
    expect(buildSteps(mode({ debate: true, rounds: 0 }), [a, b])).toHaveLength(1)
  })

  it('席は順番に発言し、全員がそれまでの全発言を見る', async () => {
    const p = createMockProvider({ respond: (req, i) => `${seatOf(req)}の発言#${i + 1}` })
    const r = await runSteps(buildSteps(cfg, [a, b, c]), opts(p))
    expect(p.maxConcurrent).toBe(1)
    expect(p.requests.map(seatOf)).toEqual(['アルファ', 'ベータ', 'ガンマ', 'アルファ', 'ベータ', 'ガンマ'])
    // 1ラウンド目のガンマは、アルファとベータの発言を見る
    expect(body(p.requests[2])).toContain('アルファの発言#1')
    expect(body(p.requests[2])).toContain('ベータの発言#2')
    // 2ラウンド目のアルファ：自分の発言は assistant、ほかの2席の発言は1つの user にまとまる
    const again = p.requests[3].messages.slice(1)
    expect(again.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(again[1].content).toBe('アルファの発言#1')
    expect(again[2].content).toBe('[ベータ]\nベータの発言#2\n\n[ガンマ]\nガンマの発言#3')
    // 最後のガンマは、それまでの5発言すべてを見る
    for (let i = 1; i <= 5; i++) expect(body(p.requests[5])).toContain(`#${i}`)
    expect(p.requests[0].messages[0].content).toContain('第1ラウンド')
    expect(p.requests[3].messages[0].content).toContain('第2ラウンド')
    expect(replies(r.transcript).map((e) => e.round)).toEqual([1, 1, 1, 2, 2, 2])
  })

  it('席の役割の指示（賛成派・反対派など）は system に入る', async () => {
    const pro = seat('pro', '賛成派', 'あなたは賛成の立場で論じてください。')
    const con = seat('con', '反対派', 'あなたは反対の立場で論じてください。')
    const p = createMockProvider()
    await runSteps(buildSteps(mode({ debate: true, rounds: 1 }), [pro, con]), opts(p, { seats: [pro, con] }))
    expect(p.requests[0].messages[0].content).toContain('賛成の立場')
    expect(p.requests[1].messages[0].content).toContain('反対の立場')
  })

  it('予算を超えたら、ラウンドの途中でも残りを止める', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'x', costUsd: 0.2 }) })
    const r = await runSteps(buildSteps(cfg, [a, b, c]), opts(p, { budgetUsd: 0.5 }))
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.calls).toBe(3)
  })

  it('まとめ役は、議論の全発言を読んで最後に1回書く', async () => {
    const p = createMockProvider({ respond: (req, i) => `${seatOf(req)}の発言#${i + 1}` })
    const r = await runSteps(buildSteps(mode({ debate: true, rounds: 2, summarizerSeatId: 'c' }), [a, b, c]), opts(p))
    expect(p.requests).toHaveLength(7)
    for (let i = 1; i <= 6; i++) expect(body(p.requests[6])).toContain(`#${i}`)
    expect(r.transcript[r.transcript.length - 1].kind).toBe('summary')
  })
})

describe('並列＋議論', () => {
  const cfg = mode({ debate: true, parallel: true, rounds: 2 })

  it('1ラウンド目だけ同時、2ラウンド目から順番', () => {
    const steps = buildSteps(cfg, [a, b, c])
    expect(steps.map((s) => [s.round, s.order])).toEqual([
      [1, 'concurrent'],
      [2, 'sequential'],
    ])
    expect(countCalls(cfg, [a, b, c])).toEqual({ min: 6, max: 6 })
  })

  it('1ラウンド目は互いの回答を見ず、2ラウンド目は1ラウンド目の全回答を見る', async () => {
    const p = createMockProvider({ respond: (req, i) => `${seatOf(req)}の発言#${i + 1}`, delayMs: 1 })
    const r = await runSteps(buildSteps(cfg, [a, b, c]), opts(p))
    for (const req of p.requests.slice(0, 3)) {
      expect(body(req)).not.toContain('の発言#')
      expect(req.messages[0].content).toContain('独立して')
    }
    for (const n of ['アルファ', 'ベータ', 'ガンマ']) {
      const first = replies(r.transcript).find((e) => e.speakerName === n)!
      expect(first.concurrent).toBe(true)
    }
    const round2First = p.requests[3]
    expect(seatOf(round2First)).toBe('アルファ')
    for (const n of ['ベータ', 'ガンマ']) expect(body(round2First)).toContain(`${n}の発言#`)
    expect(round2First.messages[round2First.messages.length - 1].role).toBe('user')
  })

  it('次のターンの1ラウンド目では、前のターンの議論は全員に見える（同時の回答だけが見えない）', async () => {
    const p = createMockProvider({ respond: (req, i) => `${seatOf(req)}の発言#${i + 1}`, delayMs: 1 })
    const first = await runSteps(buildSteps(cfg, [a, b]), opts(p, { seats: [a, b] }))
    const before = p.requests.length
    await runSteps(
      buildSteps(cfg, [a, b]),
      opts(p, { seats: [a, b], runId: 'r2', transcript: [...first.transcript, userEntry('質問2', 'r2')] }),
    )
    for (const req of p.requests.slice(before, before + 2)) {
      for (let i = 1; i <= before; i++) expect(body(req)).toContain(`#${i}`)
      expect(body(req)).not.toContain(`#${before + 1}`)
      expect(body(req)).not.toContain(`#${before + 2}`)
    }
  })

  it('ラウンド数が1なら、同時の1ラウンドだけ', () => {
    const steps = buildSteps(mode({ debate: true, parallel: true, rounds: 1 }), [a, b])
    expect(steps).toHaveLength(1)
    expect(steps[0].order).toBe('concurrent')
  })
})

describe('役割分担：流れ作業', () => {
  const cfg = mode({ roles: 'pipeline' })
  const writer = seat('w', '作成', '依頼された文章を書いてください。')
  const reviewer = seat('r', 'レビュー', '文章の問題点を指摘してください。')
  const fixer = seat('f', '修正', '指摘を反映して文章を直してください。')
  const line = [writer, reviewer, fixer]

  it('流れ作業を選ぶと、並列のチェックは無効になる', () => {
    expect(applyModeChange(mode({ parallel: true }), { roles: 'pipeline' })).toMatchObject({ roles: 'pipeline', parallel: false })
    expect(applyModeChange(cfg, { parallel: true }).parallel).toBe(false)
    expect(resolveMode(cfg, 3)).toBe('pipeline')
    expect(resolveMode(mode({ roles: 'pipeline', parallel: true }), 3)).toBe('pipeline')
  })

  it('席を並べた順に、1席ずつ順番のステップになる', () => {
    const steps = buildSteps(cfg, line)
    expect(steps.map((s) => s.seatIds)).toEqual([['w'], ['r'], ['f']])
    expect(steps.every((s) => s.order === 'sequential')).toBe(true)
    expect(countCalls(cfg, line)).toEqual({ min: 3, max: 3 })
    expect(buildSteps(cfg, [fixer, writer]).map((s) => s.seatIds[0])).toEqual(['f', 'w'])
  })

  it('各席は、元の依頼とそれまでの席の出力を見て、自分の役割の指示を受ける', async () => {
    const p = createMockProvider({ respond: (req) => `${seatOf(req)}の出力` })
    const r = await runSteps(buildSteps(cfg, line), opts(p, { seats: line, transcript: [userEntry('紹介文を書いて')] }))
    expect(p.maxConcurrent).toBe(1)
    expect(p.requests.map(seatOf)).toEqual(['作成', 'レビュー', '修正'])
    expect(p.requests[0].messages.slice(1)).toEqual([{ role: 'user', content: '[ユーザー]\n紹介文を書いて' }])
    expect(p.requests[1].messages.slice(1)).toEqual([
      { role: 'user', content: '[ユーザー]\n紹介文を書いて\n\n[作成]\n作成の出力' },
    ])
    expect(p.requests[2].messages.slice(1)).toEqual([
      { role: 'user', content: '[ユーザー]\n紹介文を書いて\n\n[作成]\n作成の出力\n\n[レビュー]\nレビューの出力' },
    ])
    expect(p.requests[1].messages[0].content).toContain('文章の問題点を指摘してください。')
    expect(p.requests[1].messages[0].content).toContain('全3工程の第2工程')
    expect(p.requests[2].messages[0].content).toContain('最終的な成果物')
    expect(replies(r.transcript).every((e) => !e.concurrent)).toBe(true)
  })

  it('まとめ役は使わない', () => {
    expect(buildSteps(mode({ roles: 'pipeline', summarizerSeatId: 'w' }), line)).toHaveLength(3)
  })

  it('予算を超えたら、残りの工程を止める', async () => {
    const p = createMockProvider({ respond: () => ({ text: 'x', costUsd: 0.6 }) })
    const r = await runSteps(buildSteps(cfg, line), opts(p, { seats: line, budgetUsd: 0.5 }))
    expect(r.outcome).toBe('budget_exceeded')
    expect(r.calls).toBe(1)
  })

  it('途中の席が失敗しても、次の席は元の依頼と成功した出力で続ける', async () => {
    const p = createMockProvider({
      respond: (req) => (seatOf(req) === 'レビュー' ? { text: '', error: 'boom' } : `${seatOf(req)}の出力`),
    })
    const r = await runSteps(buildSteps(cfg, line), opts(p, { seats: line }))
    expect(replies(r.transcript).map((e) => e.status)).toEqual(['done', 'error', 'done'])
    expect(body(p.requests[2])).toContain('作成の出力')
  })
})

describe('席の表示名', () => {
  it('空の名前や重複した名前があるときは実行できない', () => {
    expect(validateRun(mode(), [a, { ...b, name: 'アルファ' }])).toBe('seat_name_invalid')
    expect(validateRun(mode(), [{ ...a, name: '  ' }])).toBe('seat_name_invalid')
    expect(validateRun(mode(), [a, b])).toBeNull()
  })
})
