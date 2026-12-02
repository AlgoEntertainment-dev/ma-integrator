import { applyModeChange, crossReviewOn, isAgentSeat, managerSetup, resolveMode, type ModeConfig, type Seat } from '../engine'
import type { RoleTemplate } from '../catalog'
import { t } from '../i18n'

// 「進め方」（モード）の選び方と、説明の文（状態は持たない。計算だけ）。
//
// 先に、進め方を選ぶ。席は、その進め方に要る数だけ、役割（テンプレートの表示名と、役割の指示）を入れて、用意される：
// - 進め方＝席どうしが、どの順で、何を見て答えるか（1対1／同時に／話し合う／順番に引き継ぐ／マネージャーが指揮する）
// - 席＝だれが答えるか（モデルと、その席への「役割の指示」）
// 役割の指示だけでは、「同時に呼ぶ」「前の席の答えを渡す」「計画を作って承認を待つ」「確認して差し戻す」は、できない。それを決めるのが、進め方。
//
// 保存している設定（ModeConfig）の形は、前と同じ（エンジンは、変えていない）。
// 「1対1」は、「議論でも、流れ作業でも、マネージャーでもなく、席が1つ」のこと。

// 画面の名前：parallel＝「比較」（同じ依頼に、同時に答えて、見比べる）／tasks＝「並列」（人が作業を分けて、作業ごとに席を選び、同時に動かす）
export type ModeChoice = 'single' | 'parallel' | 'debate' | 'pipeline' | 'manager' | 'tasks'

export const MODE_CHOICES: ModeChoice[] = ['single', 'parallel', 'debate', 'pipeline', 'tasks', 'manager']

/** 0.6.1（C）：進め方の選び方で、先に出す2つ（よく使う）。ほかは「ほかの進め方」にまとめる（どれも消さない） */
export const PRIMARY_MODES: ModeChoice[] = ['single', 'manager']
export const OTHER_MODES: ModeChoice[] = MODE_CHOICES.filter((c) => !PRIMARY_MODES.includes(c))

/** その進め方に要る、席の数（1対1と並列は、1つから。ほかは、2つ以上） */
export const MIN_SEATS: Record<ModeChoice, number> = { single: 1, parallel: 2, debate: 2, pipeline: 2, manager: 2, tasks: 1 }

/** いまの設定と席の数は、どの進め方か */
export function choiceOf(config: ModeConfig, seatCount: number): ModeChoice {
  if (config.roles === 'manager') return config.direct ? 'tasks' : 'manager'
  if (config.roles === 'pipeline') return 'pipeline'
  if (config.debate) return 'debate'
  return seatCount >= 2 ? 'parallel' : 'single'
}

/** その進め方を選んだときに、設定に入れる変更（同時に選べない組み合わせは、エンジンの側の決まりが解く） */
export function changeFor(choice: ModeChoice): Partial<ModeConfig> {
  switch (choice) {
    case 'single':
      return { parallel: false, debate: false, roles: 'off' }
    case 'parallel':
      return { parallel: true, debate: false, roles: 'off' }
    case 'debate':
      // 「1ラウンド目だけ、同時に答える」は、選んだあとで、自分でチェックする（前の進め方のチェックを、引き継がない）
      return { debate: true, parallel: false, roles: 'off' }
    case 'pipeline':
      return { roles: 'pipeline' }
    case 'manager':
      // 「互いに関係しない作業は、同時に進める」は、オンから始める（同時に進める数は、設定の上限まで。既定は2つ）。
      // 「別の会社のレビュー」は、エージェントの作業ごとに、作業者と違う会社のモデルを、自動で選ぶ
      return { roles: 'manager', parallel: true, autoReview: true, direct: false }
    case 'tasks':
      // 新しい「並列」：マネージャー型の仕組みで、計画（作業の分け方）だけを人が作る。確認・レビューは、作業ごとに、あとから頼む
      return { roles: 'manager', parallel: true, autoReview: false, direct: true }
  }
}

/** 進め方を選ぶ前後で変わるもの：席、しまっておく席、設定 */
export interface Arrangement {
  seats: Seat[]
  /** 1対1にしたときに、しまっておく席（ほかの進め方に戻すと、戻ってくる） */
  bench: Seat[]
  mode: ModeConfig
}

/** 席の用意に使うもの */
export interface SeatSupplies {
  /** いまある席に足す、新しい席を作る（表示名は、あとで付け直す） */
  makeSeat: (existing: Seat[]) => Seat
  /** その進め方の、最初から入れておく役割（テンプレートの席）。無ければ、役割なしの席にする */
  template?: RoleTemplate['seats']
  /** テンプレートに出てくる、表示名と、役割の指示（「自分で書いたものではない」と見分けるため） */
  stock: { names: string[]; roles: string[] }
}

/** 「AI 1」のような、最初に付く表示名か（0.6.37 までの「席1」も、同じに扱う） */
const isPlainName = (name: string): boolean => {
  const n = /\d+/.exec(name)
  return !!n && (name === t.seats.defaultName(Number(n[0])) || name === `席${n[0]}`)
}

/**
 * 進め方を選んだときの、席の用意。
 * - 数：1対1は、最初の席だけを残す（2つ目からの席は、消さずに、しまっておく）。ほかは、しまってあった席を戻し、
 *   その進め方に要る数（テンプレートがあれば、その席の数）になるまで、新しい席を足す
 * - 表示名と、役割の指示：その進め方のテンプレートのものを入れる（テンプレートの無い進め方では、役割なしの「席1」「席2」に戻す）。
 *   ただし、**自分で書いたものは、変えない**（変えるのは、空のもの・最初の表示名・テンプレートから入ったままのもの、だけ）
 * - モデルは、変えない。Web 検索は、ここではオンにしない（テンプレートから入った役割を外すときは、オフに戻す）
 */
export function arrangeFor(current: { seats: Seat[]; bench?: Seat[]; mode: ModeConfig }, choice: ModeChoice, supplies: SeatSupplies): Arrangement {
  let seats = current.seats
  let bench = current.bench ?? []
  if (choice === 'single') {
    bench = [...seats.slice(1), ...bench]
    seats = seats.slice(0, 1)
  } else {
    seats = [...seats, ...bench]
    bench = []
  }
  const template = choice === 'single' || choice === 'parallel' || choice === 'tasks' ? undefined : supplies.template
  const wanted = choice === 'single' ? 1 : Math.max(MIN_SEATS[choice], template?.length ?? 0)
  while (seats.length < wanted) seats = [...seats, supplies.makeSeat(seats)]

  const stockNames = new Set(supplies.stock.names)
  const stockRoles = new Set(supplies.stock.roles.map((r) => r.trim()))
  // 1. 役割の指示と、テンプレートの表示名。自分で付けた表示名は、そのまま（undefined は、あとで「席N」を付ける）
  const dressed = seats.map((seat, i) => {
    const role = seat.role?.trim() ?? ''
    const ownRole = role !== '' && !stockRoles.has(role)
    // 表示名がテンプレートにある言葉（「仕上げ」など）でも、役割を自分で書いた席なら、自分で付けた名前とみなす
    const ownName = !isPlainName(seat.name) && (ownRole || !stockNames.has(seat.name))
    const part = template?.[i]
    const newRole = ownRole ? (seat.role ?? '') : (part?.role ?? '')
    // テンプレートから入った役割を外す・入れ替えるときは、その席の Web 検索を、オフに戻す
    const searchOff = !ownRole && role !== '' && newRole !== seat.role && !!seat.webSearch
    const next: Seat = newRole === (seat.role ?? '') && !searchOff ? seat : { ...seat, role: newRole, ...(searchOff ? { webSearch: false } : {}) }
    return { seat: next, name: ownName ? seat.name : part?.name }
  })
  // 2. 表示名が重ならないように、決める
  const taken = new Set<string>()
  const named = dressed.map(({ seat, name }) => {
    let final = name
    for (let n = 2; final !== undefined && taken.has(final); n++) final = `${name}${n}`
    if (final !== undefined) taken.add(final)
    return { seat, name: final }
  })
  let n = 1
  seats = named.map(({ seat, name }) => {
    let final = name
    if (final === undefined) {
      while (taken.has(t.seats.defaultName(n))) n++
      final = t.seats.defaultName(n)
      taken.add(final)
    }
    return final === seat.name ? seat : { ...seat, name: final }
  })

  let mode = applyModeChange(current.mode, changeFor(choice))
  if (choice === 'manager' && template) {
    // テンプレートの最初の席が、マネージャー。レビューの席が決めてあれば、それも
    const reviewerAt = template.findIndex((part) => part.reviewer)
    mode = { ...mode, managerSeatId: seats[0].id, ...(reviewerAt >= 0 ? { reviewerSeatId: seats[reviewerAt].id } : {}) }
  }
  return { seats, bench, mode }
}

/** その進め方を選んだときに、最初から入れておくテンプレート（その進め方の、最初のもの。エージェントの席があるものは、除く） */
export function defaultTemplate(templates: RoleTemplate[], choice: ModeChoice): RoleTemplate | undefined {
  return templates.find((tpl) => tpl.mode === choice && !tpl.seats.some((s) => s.agent))
}

/** テンプレートに出てくる、表示名と、役割の指示の全部 */
export function templateStock(templates: RoleTemplate[]): SeatSupplies['stock'] {
  const seats = templates.flatMap((tpl) => tpl.seats)
  return { names: seats.map((s) => s.name), roles: seats.map((s) => s.role) }
}

/** その席を、いまの進め方で外せるか（要る数より、少なくはできない） */
export const canRemoveSeat = (config: ModeConfig, seatCount: number): boolean => seatCount > MIN_SEATS[choiceOf(config, seatCount)]

/** いまの進め方での、その席の持ち場（席の並びに付ける、短い目印）。無ければ、空 */
export function seatBadge(config: ModeConfig, seats: Seat[], seatId: string): string {
  const index = seats.findIndex((s) => s.id === seatId)
  if (index < 0) return ''
  const summarizer = config.summarizerSeatId === seatId ? t.bar.badges.summarizer : ''
  switch (choiceOf(config, seats.length)) {
    case 'manager': {
      const setup = managerSetup(config, seats)
      if (setup?.manager.id === seatId) return t.bar.badges.manager
      return setup?.reviewer?.id === seatId ? t.bar.badges.reviewer : t.bar.badges.worker
    }
    case 'pipeline':
      return t.bar.badges.nth(index + 1)
    case 'debate':
      return [t.bar.badges.nth(index + 1), summarizer].filter(Boolean).join('・')
    case 'parallel':
      return summarizer
    case 'tasks':
      return t.bar.badges.worker
    case 'single':
      return ''
  }
}

/**
 * 0.6.48：＋で席を足すときに選べる役割。member は、役割の無い席（話し合い・比較の、ふつうの席）。
 * 選べるものが無い進め方（順番に引き継ぐ・並列）は、空。そのときは、選ばずに足す
 */
export type SeatPart = 'member' | 'worker' | 'reviewer' | 'manager' | 'summarizer'

export function addParts(config: ModeConfig, seatCount: number): SeatPart[] {
  switch (choiceOf(config, seatCount)) {
    case 'manager':
      return ['worker', 'reviewer', 'manager']
    case 'debate':
    case 'parallel':
      return ['member', 'summarizer']
    default:
      return []
  }
}

/** 0.6.2（A）：席の札の役割の種類（色を分けるため）。札の言葉は seatBadge */
export type SeatRole = 'manager' | 'worker' | 'reviewer' | 'order' | 'summarizer' | ''

export function seatRole(config: ModeConfig, seats: Seat[], seatId: string): SeatRole {
  if (!seats.some((s) => s.id === seatId)) return ''
  const summarizer = config.summarizerSeatId === seatId
  switch (choiceOf(config, seats.length)) {
    case 'manager': {
      const setup = managerSetup(config, seats)
      if (setup?.manager.id === seatId) return 'manager'
      return setup?.reviewer?.id === seatId ? 'reviewer' : 'worker'
    }
    case 'pipeline':
      return 'order'
    case 'debate':
      return summarizer ? 'summarizer' : 'order'
    case 'parallel':
      return summarizer ? 'summarizer' : ''
    case 'tasks':
      return 'worker'
    case 'single':
      return ''
  }
}

/** いまの席と設定で、だれが、どの順で動くかを、1〜2文で言う */
export function flowText(config: ModeConfig, seats: Seat[]): string {
  if (seats.length === 0) return ''
  const names = seats.map((s) => s.name)
  const summarizer = seats.find((s) => s.id === config.summarizerSeatId)?.name
  if (config.roles === 'manager' && config.direct) return t.mode.flow.tasks(names)
  switch (resolveMode(config, seats.length)) {
    case 'single':
      return t.mode.flow.single(names[0])
    case 'parallel':
      return t.mode.flow.parallel(names) + (summarizer ? t.mode.flow.summarized(summarizer) : '')
    case 'debate':
      return t.mode.flow.debate(names, config.rounds) + (summarizer ? t.mode.flow.summarized(summarizer) : '')
    case 'parallel_debate':
      return t.mode.flow.parallelDebate(names, config.rounds) + (summarizer ? t.mode.flow.summarized(summarizer) : '')
    case 'pipeline':
      return t.mode.flow.pipeline(names)
    case 'manager': {
      const setup = managerSetup(config, seats)
      if (!setup) return ''
      // 差分を見直すのは、エージェントの作業だけ。レビューの席が無くても、自動で選ぶ設定なら、そう言う
      const reviews = setup.workers.some(isAgentSeat) && crossReviewOn(config, setup.reviewer)
      return t.mode.flow.manager(
        setup.manager.name,
        setup.workers.map((s) => s.name),
        reviews ? (setup.reviewer ? t.mode.flow.reviewerOrAuto(setup.reviewer.name) : t.mode.flow.autoReviewer) : undefined,
      )
    }
  }
}
