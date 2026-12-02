import { describe, expect, it } from 'vitest'
import { applyModeChange, DEFAULT_MODE, resolveMode, type ModeConfig, type Seat } from '../engine'
import { memoryStorage, bundledOnlyCatalog } from '../platform/memory'
import { createCore } from './core'
import type { RoleTemplate } from '../catalog'
import { t } from '../i18n'
import { MIN_SEATS, MODE_CHOICES, addParts, arrangeFor, canRemoveSeat, changeFor, choiceOf, defaultTemplate, flowText, seatBadge, seatRole, templateStock, type ModeChoice, type SeatSupplies } from './modeChoice'

// 「進め方」（モード）を、先に、5つの中から1つ選ぶ。席は、その進め方に要る数だけ、用意される。
// エンジンが持つ設定（並列・議論・流れ作業・マネージャー）の形は、前と同じ。

const seat = (id: string, name: string, role = ''): Seat => ({ id, name, providerId: 'mock', modelId: 'mock/model', role }) as Seat
const seats = [seat('s1', '計画係'), seat('s2', '書く係'), seat('s3', '直す係')]
let made = 0
const makeSeat = (existing: Seat[]): Seat => seat(`new${++made}`, `AI ${existing.length + 1}`)
const pick = (config: ModeConfig, choice: ModeChoice): ModeConfig => applyModeChange(config, changeFor(choice))

// テンプレート（進め方ごとの、表示名と、役割の指示の組）
const templates: RoleTemplate[] = [
  { id: 'd', label: '賛成と反対', description: '', mode: 'debate', seats: [{ name: '賛成派', role: '賛成の立場で' }, { name: '反対派', role: '反対の立場で' }] },
  { id: 'p', label: '作成→レビュー→修正', description: '', mode: 'pipeline', seats: [{ name: '作成', role: '最初の版を作る' }, { name: 'レビュー', role: '点検する' }, { name: '修正', role: '直す' }] },
  { id: 'a', label: 'エージェント', description: '', mode: 'manager', seats: [{ name: '責任者', role: '分ける' }, { name: '実装係', role: '実装する', agent: true }] },
  { id: 'm', label: 'マネージャー＋調査係＋執筆係', description: '', mode: 'manager', seats: [{ name: 'マネージャー', role: '責任を持つ' }, { name: '調査係', role: '調べる', webSearch: true }, { name: '執筆係', role: '書く', reviewer: true }] },
]
/** テンプレートなし（席の数と、出し入れだけを見る） */
const plain: SeatSupplies = { makeSeat, stock: { names: [], roles: [] } }
/** その進め方の、最初のテンプレートを入れる（コアと同じ） */
const withTemplate = (choice: ModeChoice): SeatSupplies => ({ makeSeat, template: defaultTemplate(templates, choice)?.seats, stock: templateStock(templates) })
const fresh = (): { seats: Seat[]; mode: ModeConfig } => ({ seats: [seat('s1', 'AI 1')], mode: DEFAULT_MODE })
const look = (list: Seat[]): string[] => list.map((s) => `${s.name}：${s.role}`)

describe('進め方の選び方', () => {
  it('6つのどれを選んでも、選んだものが、いまの進め方になる（どの状態からでも）', () => {
    const expected = { single: 'single', parallel: 'parallel', debate: 'debate', pipeline: 'pipeline', manager: 'manager', tasks: 'manager' } as const
    for (const from of MODE_CHOICES) {
      for (const to of MODE_CHOICES) {
        const before = arrangeFor(fresh(), from, withTemplate(from))
        const after = arrangeFor(before, to, withTemplate(to))
        expect(choiceOf(after.mode, after.seats.length), `${from} → ${to}`).toBe(to)
        expect(resolveMode(after.mode, after.seats.length), `${from} → ${to}`).toBe(expected[to])
        // 表示名は、重ならない
        expect(new Set(after.seats.map((s) => s.name)).size, `${from} → ${to}`).toBe(after.seats.length)
      }
    }
  })

  it('その進め方に要る数の席が、用意される：1対1は1つ、ほかは2つ以上', () => {
    for (const choice of MODE_CHOICES) {
      const { seats: prepared } = arrangeFor({ seats: [seats[0]], mode: DEFAULT_MODE }, choice, plain)
      expect(prepared, choice).toHaveLength(MIN_SEATS[choice])
      // 自分で付けた表示名と、モデルは、そのまま
      expect(prepared[0]).toBe(seats[0])
    }
    // 要る数より多い席は、減らさない
    expect(arrangeFor({ seats, mode: DEFAULT_MODE }, 'debate', plain).seats).toEqual(seats)
  })

  it('選ぶと、その進め方のテンプレートの、表示名と、役割の指示が入る（席の数も、テンプレートに合わせる）', () => {
    expect(look(arrangeFor(fresh(), 'debate', withTemplate('debate')).seats)).toEqual(['賛成派：賛成の立場で', '反対派：反対の立場で'])
    expect(look(arrangeFor(fresh(), 'pipeline', withTemplate('pipeline')).seats)).toEqual(['作成：最初の版を作る', 'レビュー：点検する', '修正：直す'])
    // マネージャー：エージェントの席があるテンプレートは、選ばない。最初の席がマネージャー、テンプレートが決めた席がレビュー
    const manager = arrangeFor(fresh(), 'manager', withTemplate('manager'))
    expect(look(manager.seats)).toEqual(['マネージャー：責任を持つ', '調査係：調べる', '執筆係：書く'])
    expect(manager.mode.managerSeatId).toBe(manager.seats[0].id)
    expect(manager.mode.reviewerSeatId).toBe(manager.seats[2].id)
    // Web 検索は、ここではオンにしない（料金がかかるので、自分で選んでもらう）
    expect(manager.seats.some((s) => s.webSearch)).toBe(false)
    // 並列と、1対1には、役割が無い
    expect(look(arrangeFor(fresh(), 'parallel', withTemplate('parallel')).seats)).toEqual(['AI 1：', 'AI 2：'])
    expect(look(arrangeFor(fresh(), 'single', withTemplate('single')).seats)).toEqual(['AI 1：'])
  })

  it('進め方を替えると、前の進め方の役割は残らない（流れ作業の「作成・レビュー・修正」が、議論や並列に残らない）', () => {
    const pipeline = arrangeFor(fresh(), 'pipeline', withTemplate('pipeline'))
    const debate = arrangeFor(pipeline, 'debate', withTemplate('debate'))
    expect(look(debate.seats)).toEqual(['賛成派：賛成の立場で', '反対派：反対の立場で', 'AI 1：'])
    const parallel = arrangeFor(debate, 'parallel', withTemplate('parallel'))
    expect(look(parallel.seats)).toEqual(['AI 1：', 'AI 2：', 'AI 3：'])
    // モデルと、席そのもの（ID）は、変わらない
    expect(parallel.seats.map((s) => s.id)).toEqual(pipeline.seats.map((s) => s.id))
    // テンプレートから入った役割を外すときは、Web 検索も、オフに戻す
    const searching = { ...pipeline, seats: pipeline.seats.map((s) => ({ ...s, webSearch: true })) }
    expect(arrangeFor(searching, 'parallel', withTemplate('parallel')).seats.some((s) => s.webSearch)).toBe(false)
  })

  it('自分で書いた表示名と、役割の指示は、進め方を替えても、変えない', () => {
    const own = { seats: [seat('s1', 'うちの編集長', '社内の言葉づかいで書く'), seat('s2', 'AI 2'), seat('s3', '修正', '直す')], mode: DEFAULT_MODE }
    const debate = arrangeFor(own, 'debate', withTemplate('debate'))
    // 1つ目：表示名も、役割も、自分のもの → そのまま。2つ目：どちらも最初のまま → テンプレート。3つ目：テンプレートから入ったまま → 外す
    expect(look(debate.seats)).toEqual(['うちの編集長：社内の言葉づかいで書く', '反対派：反対の立場で', 'AI 1：'])
    expect(debate.seats[0]).toBe(own.seats[0])
    // 役割だけ自分で書いた席：表示名は、テンプレートのものになる
    const half = arrangeFor({ seats: [seat('s1', 'AI 1', '関西弁で'), seat('s2', 'AI 2')], mode: DEFAULT_MODE }, 'debate', withTemplate('debate'))
    expect(look(half.seats)).toEqual(['賛成派：関西弁で', '反対派：反対の立場で'])
    // 0.6.37 までの最初の名前（「席2」）も、最初のままの名前として扱う
    const old = arrangeFor({ seats: [seat('s1', '席1'), seat('s2', '席2')], mode: DEFAULT_MODE }, 'debate', withTemplate('debate'))
    expect(look(old.seats)).toEqual(['賛成派：賛成の立場で', '反対派：反対の立場で'])
  })

  it('1対1にすると、2つ目からの席は、消さずにしまっておく。ほかの進め方に戻すと、戻ってくる', () => {
    const start = { seats, mode: pick(DEFAULT_MODE, 'pipeline') }
    const single = arrangeFor(start, 'single', plain)
    expect(single.seats).toEqual([seats[0]])
    expect(single.bench).toEqual([seats[1], seats[2]])
    const back = arrangeFor(single, 'parallel', plain)
    expect(back.seats).toEqual(seats)
    expect(back.bench).toEqual([])
  })

  it('1対1は「席が1つで、議論でも、流れ作業でも、マネージャーでもない」こと。席が2つ以上なら、並列', () => {
    expect(choiceOf(DEFAULT_MODE, 1)).toBe('single')
    expect(choiceOf(DEFAULT_MODE, 3)).toBe('parallel')
    expect(choiceOf({ ...DEFAULT_MODE, parallel: true }, 1)).toBe('single')
    // 前の版で保存した会話（チェックの組み合わせ）も、どれか1つとして出る
    expect(choiceOf({ ...DEFAULT_MODE, parallel: true, debate: true }, 3)).toBe('debate')
    expect(choiceOf({ ...DEFAULT_MODE, parallel: true, roles: 'manager' }, 3)).toBe('manager')
    // 「1ラウンド目だけ同時」は、議論の中の選択として残る
    expect(resolveMode(applyModeChange(pick(DEFAULT_MODE, 'debate'), { parallel: true }), 3)).toBe('parallel_debate')
  })

  it('席は、その進め方に要る数より、少なくはできない', () => {
    expect(canRemoveSeat(DEFAULT_MODE, 1)).toBe(false)
    expect(canRemoveSeat(pick(DEFAULT_MODE, 'parallel'), 2)).toBe(false)
    expect(canRemoveSeat(pick(DEFAULT_MODE, 'parallel'), 3)).toBe(true)
    expect(canRemoveSeat(pick(DEFAULT_MODE, 'manager'), 2)).toBe(false)
  })
})

describe('席の並びに付ける、持ち場の目印', () => {
  it('マネージャー：マネージャー・作業・レビュー', () => {
    const agent = { ...seat('a', 'エージェント'), providerId: 'agent', modelId: 'codex' }
    const all = [...seats, agent]
    const mode = { ...pick(DEFAULT_MODE, 'manager'), reviewerSeatId: 's3' }
    expect(all.map((s) => seatBadge(mode, all, s.id))).toEqual(['指揮', '作業', 'レビュー', '作業'])
    // マネージャー席を替えると、目印も変わる
    expect(seatBadge({ ...mode, managerSeatId: 's2' }, all, 's2')).toBe('指揮')
    expect(seatBadge({ ...mode, managerSeatId: 's2' }, all, 's1')).toBe('作業')
  })

  it('0.6.2：役割ごとに色を付けるための、役割の名前', () => {
    const agent = { ...seat('a', 'エージェント'), providerId: 'agent', modelId: 'codex' }
    const all = [...seats, agent]
    const mode = { ...pick(DEFAULT_MODE, 'manager'), reviewerSeatId: 's3' }
    expect(all.map((s) => seatRole(mode, all, s.id))).toEqual(['manager', 'worker', 'reviewer', 'worker'])
    expect(seatRole(pick(DEFAULT_MODE, 'pipeline'), seats, 's2')).toBe('order')
    expect(seatRole({ ...pick(DEFAULT_MODE, 'debate'), summarizerSeatId: 's2' }, seats, 's2')).toBe('summarizer')
    expect(seatRole(mode, all, 'nobody')).toBe('')
  })

  it('流れ作業と議論は、順番。並列と議論は、まとめ役。1対1は、何も付けない', () => {
    expect(seats.map((s) => seatBadge(pick(DEFAULT_MODE, 'pipeline'), seats, s.id))).toEqual(['1番目', '2番目', '3番目'])
    expect(seatBadge({ ...pick(DEFAULT_MODE, 'debate'), summarizerSeatId: 's2' }, seats, 's2')).toBe('2番目・まとめ役')
    expect(seats.map((s) => seatBadge({ ...pick(DEFAULT_MODE, 'parallel'), summarizerSeatId: 's1' }, seats, s.id))).toEqual(['まとめ役', '', ''])
    expect(seatBadge(DEFAULT_MODE, [seats[0]], 's1')).toBe('')
  })
})

describe('いまの動きの説明', () => {
  it('流れ作業：並べた順に引き継いで、最後の席の答えで終わる', () => {
    const text = flowText(pick(DEFAULT_MODE, 'pipeline'), seats)
    expect(text).toContain('計画係 → 書く係 → 直す係')
    expect(text).toContain('最後の 直す係 の答えで、終わりです')
  })

  it('マネージャー：マネージャーが計画して、ほかの席が作業し、マネージャーが確かめて、報告で終わる', () => {
    const text = flowText(pick(DEFAULT_MODE, 'manager'), seats)
    expect(text).toContain('計画係 が計画を作る → あなたが承認 → 書く係・直す係 が作業')
    expect(text).toContain('計画係 が報告して、終わりです')
    // マネージャー席を替えると、説明も変わる
    const other = flowText({ ...pick(DEFAULT_MODE, 'manager'), managerSeatId: 's3' }, seats)
    expect(other).toContain('直す係 が計画を作る')
    expect(other).toContain('計画係・書く係 が作業')
  })

  it('マネージャー：「同時に進める」と「別の会社のレビュー（自動）」は、オンから始める。エージェントの作業者がいれば、説明に出す', () => {
    const mode = pick(DEFAULT_MODE, 'manager')
    expect(mode).toMatchObject({ parallel: true, autoReview: true })
    const withAgent = [seats[0], { ...seats[1], providerId: 'agent', modelId: 'claude' }]
    expect(flowText(mode, withAgent)).toContain(t.mode.flow.autoReviewer)
    // レビューをしない設定・API の作業者だけなら、出さない
    expect(flowText({ ...mode, autoReview: false }, withAgent)).not.toContain(t.mode.flow.autoReviewer)
    expect(flowText(mode, seats)).not.toContain(t.mode.flow.autoReviewer)
    // レビューの席を決めてあれば、その名前と、同じ会社の作業は自動で選ぶこと
    const reviewer = { ...seats[2], providerId: 'openai', modelId: 'gpt-x' }
    expect(flowText({ ...mode, reviewerSeatId: reviewer.id }, [...withAgent, reviewer])).toContain(t.mode.flow.reviewerOrAuto(reviewer.name))
  })

  it('並列と議論：まとめ役がいれば、最後にまとめる', () => {
    expect(flowText(pick(DEFAULT_MODE, 'parallel'), seats)).toContain('計画係・書く係・直す係 が、同時に答えます')
    const debate = { ...pick(DEFAULT_MODE, 'debate'), rounds: 2, summarizerSeatId: 's1' }
    const text = flowText(debate, seats)
    expect(text).toContain('計画係 → 書く係 → 直す係 の順に発言して、2周します')
    expect(text).toContain('最後に、計画係 が、全員の発言をまとめます')
  })

  it('1対1：その席が答える、と出す', () => {
    expect(flowText(DEFAULT_MODE, [seats[0]])).toContain('計画係 が答えます（1対1）')
    expect(flowText(DEFAULT_MODE, [])).toBe('')
  })
})

describe('コア：進め方を選ぶコマンド', () => {
  async function start() {
    const core = createCore(
      { provider: () => undefined, storage: memoryStorage({}), keyReadiness: async () => ({ locked: false, ready: {} }), onKeysChanged: () => undefined, catalog: bundledOnlyCatalog() },
      () => undefined,
    )
    await core.init()
    const conv = () => core.getState().conversations[0]
    return { core, conv, convId: conv().id }
  }

  it('新しい会話は、1対1で始まる。進め方を選ぶと、要る数の席が用意される', async () => {
    const { core, conv, convId } = await start()
    expect(choiceOf(conv().mode, conv().seats.length)).toBe('single')
    const first = conv().seats[0]

    core.handle({ type: 'mode_choose', convId, choice: 'manager' })
    // 同梱のテンプレート「マネージャー＋調査係＋執筆係」の、表示名と、役割の指示が入る。モデルは、変わらない
    expect(conv().seats.map((s) => s.name)).toEqual(['マネージャー', '調査係', '執筆係'])
    expect(conv().seats.every((s) => (s.role ?? '').length > 0)).toBe(true)
    expect(conv().seats[0]).toMatchObject({ id: first.id, providerId: first.providerId, modelId: first.modelId })
    expect(conv().mode).toMatchObject({ roles: 'manager', managerSeatId: first.id })

    // 並列に替えると、役割は外れる
    core.handle({ type: 'mode_choose', convId, choice: 'parallel' })
    expect(conv().seats.map((s) => `${s.name}：${s.role}`)).toEqual(['AI 1：', 'AI 2：', 'AI 3：'])
  })

  it('1対1にすると、ほかの席は、しまっておかれる（保存もされる）。戻すと、戻る', async () => {
    const { core, conv, convId } = await start()
    core.handle({ type: 'mode_choose', convId, choice: 'pipeline' })
    core.handle({ type: 'seat_add', convId })
    core.handle({ type: 'seat_update', convId, seatId: conv().seats[3].id, patch: { name: '仕上げ', role: '読みやすく直す' } })
    const three = conv().seats
    expect(three).toHaveLength(4)

    core.handle({ type: 'mode_choose', convId, choice: 'single' })
    // 残る席は、最初の席（モデルは同じ）。テンプレートから入った役割は、外れる
    expect(conv().seats).toHaveLength(1)
    expect(conv().seats[0]).toMatchObject({ id: three[0].id, modelId: three[0].modelId, name: 'AI 1', role: '' })
    expect(conv().bench).toEqual([three[1], three[2], three[3]])
    expect(resolveMode(conv().mode, conv().seats.length)).toBe('single')

    core.handle({ type: 'mode_choose', convId, choice: 'debate' })
    expect(conv().seats.map((s) => s.id)).toEqual(three.map((s) => s.id))
    expect(conv().bench).toBeUndefined()
    expect(conv().mode.debate).toBe(true)
    // 自分で書いた席は、そのまま戻ってくる
    expect(conv().seats[3]).toEqual(three[3])
  })

  it('席は、進め方に要る数より、少なくできない。知らない進め方は、受け付けない', async () => {
    const { core, conv, convId } = await start()
    core.handle({ type: 'seat_remove', convId, seatId: conv().seats[0].id })
    expect(conv().seats).toHaveLength(1)

    core.handle({ type: 'mode_choose', convId, choice: 'parallel' })
    core.handle({ type: 'seat_remove', convId, seatId: conv().seats[1].id })
    expect(conv().seats).toHaveLength(2)
    core.handle({ type: 'seat_add', convId })
    core.handle({ type: 'seat_remove', convId, seatId: conv().seats[2].id })
    expect(conv().seats).toHaveLength(2)

    const before = conv()
    core.handle({ type: 'mode_choose', convId, choice: 'unknown' as ModeChoice })
    expect(conv()).toBe(before)
  })

  it('0.6.48：＋で、役割を選んで足せる（指揮・レビュー・まとめ役）。選べない役割は、ふつうの席になる', async () => {
    const { core, conv, convId } = await start()
    core.handle({ type: 'mode_choose', convId, choice: 'manager' })
    expect(addParts(conv().mode, conv().seats.length)).toEqual(['worker', 'reviewer', 'manager'])
    const seatsOf = () => conv().seats
    const roleOf = (i: number) => seatRole(conv().mode, seatsOf(), seatsOf()[i].id)

    core.handle({ type: 'seat_add', convId, part: 'reviewer' })
    expect(seatsOf()).toHaveLength(4)
    expect(roleOf(3)).toBe('reviewer')

    core.handle({ type: 'seat_add', convId, part: 'manager' })
    expect(roleOf(4)).toBe('manager')
    // 前の指揮役は、作業に回る
    expect(roleOf(0)).toBe('worker')

    core.handle({ type: 'seat_add', convId, part: 'worker' })
    expect(roleOf(5)).toBe('worker')
    expect(conv().mode.managerSeatId).toBe(seatsOf()[4].id)

    // 話し合い：まとめ役を選べる。指揮は選べないので、ふつうの席として足す
    core.handle({ type: 'mode_choose', convId, choice: 'debate' })
    expect(addParts(conv().mode, conv().seats.length)).toEqual(['member', 'summarizer'])
    const lead = conv().mode.managerSeatId
    core.handle({ type: 'seat_add', convId, part: 'manager' })
    expect(conv().mode.managerSeatId).toBe(lead)
    core.handle({ type: 'seat_add', convId, part: 'summarizer' })
    expect(conv().mode.summarizerSeatId).toBe(seatsOf().at(-1)?.id)
    expect(seatBadge(conv().mode, seatsOf(), seatsOf().at(-1)!.id)).toContain(t.bar.badges.summarizer)

    // 順番に引き継ぐ：選ぶものは無い
    core.handle({ type: 'mode_choose', convId, choice: 'pipeline' })
    expect(addParts(conv().mode, conv().seats.length)).toEqual([])
  })
})
