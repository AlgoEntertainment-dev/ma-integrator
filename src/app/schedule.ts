import { isRunOpen } from '../engine'
import { cliKindOf, isGoogleOptInCliKind } from '../engine/cliSeat'
import type { Conversation } from './types'
import { fence } from './issues'

// 0.6.24：決まった時間に動かす（会話ごとに1つ）。その時刻に、決めた依頼を、その会話に送る（人が送るのと同じ）。
// - 動かすのは、アプリが動いているときだけ（PC を閉じていた・アプリを止めていた回は、15 分を過ぎたら見送る。あとからまとめて動かさない）
// - 1つの時刻は、1回だけ。いまの時刻を過ぎてから決めたときは、次の回から
// - Google の CLI の席（Google のログインで動く）がある会話は、動かさない（規約違反のおそれがあるうえ、人が見ていないときに動くため）
// - 動いている・人の答えを待っている・前の実行を取り込んでいない会話は、動かさない（見送った訳を残す）
// - 費用は、いつもの予算と上限で守る（決まった時間の実行も、同じ）
// 0.6.42：1日に何回も（時刻をいくつも・何時間ごと）・毎回新しい会話で動かす・回の履歴・今すぐ動かす
// 0.6.64：マネージャー型・並列で、予約の回の計画を、人を待たずに承認する（autoApprove。計画に問題があるときは、待つ）
// 0.8.46：会話ごとに、予定をいくつも（それぞれの時刻・曜日・依頼）。予定ごとに、その時間に、前の回から届いたメールを全部読んで、依頼に添える（mail）

export interface Schedule {
  /** 0.8.46：会話の中で、予定を見分ける（0.8.45 までの1つだけの予定は 'main'） */
  id: string
  /** 0.8.46：予定の名前（一覧に出す。空なら依頼の1行目） */
  name?: string
  enabled: boolean
  /** 送る依頼 */
  text: string
  /** 時刻（この PC の時刻で HH:MM。早い順・重なりなし。1〜24 個）。0.6.41 までは time の1つだけ */
  times: string[]
  /** 曜日（0 が日曜）。空なら動かさない */
  days: number[]
  /** 0.6.42：送る先。here＝この会話（続きとして）／new＝毎回、同じ設定の新しい会話を作って送る */
  target?: 'here' | 'new'
  /** 0.6.64：予約の回の計画を、人を待たずに承認する（マネージャー型・並列のとき） */
  autoApprove?: boolean
  /** 最後に扱った回（その回の時刻。ミリ秒）。同じ回を、2回動かさない */
  lastSlot?: number
  /** 最後の回の様子 */
  last?: { at: number; result: 'started' | 'skipped'; reason?: ScheduleSkip; error?: string }
  /** 0.6.42：回の履歴（新しい順。SCHEDULE_HISTORY_MAX 件まで） */
  history?: ScheduleRun[]
  /** 0.8.46：その時間に、受け箱のメールを読んで、依頼に添える */
  mail?: ScheduleMail
  /** 0.8.46：最後にメールを渡した時刻（ミリ秒）。次の回は、これより後に届いたものを読む */
  mailSince?: number
  /** 0.8.46：もう渡したメール（UID。新しい順・SCHEDULE_MAIL_SEEN_MAX 個まで）。同じ日の中で、2回渡さない */
  mailSeen?: number[]
}

/** 0.8.46：予定の時間に読むメール */
export interface ScheduleMail {
  /** 「保管したログイン」の受け箱 */
  mailboxId: string
  /** 1回に渡す数の上限（新しいほうから。1〜SCHEDULE_MAIL_MAX） */
  max: number
  /** 新しいメールが無ければ、その回は動かさない */
  skipEmpty: boolean
}

/** 0.6.42：1回ぶんの記録 */
export interface ScheduleRun {
  at: number
  result: 'started' | 'skipped'
  reason?: ScheduleSkip
  /** 「今すぐ動かす」で動かした */
  manual?: boolean
  /** 新しい会話で動かしたときの、その会話 */
  convId?: string
  /** 0.8.46：添えたメールの数 */
  mails?: number
  /** 0.8.46：メールを読めなかった訳（短く） */
  error?: string
}

/** 0.8.46：nomail＝新しいメールが無かった（無ければ動かさない、のとき）／mail＝メールを読めなかった */
export type ScheduleSkip = 'busy' | 'google' | 'blocked' | 'integrate' | 'nomail' | 'mail'

/** 時刻を過ぎてから、動かすのを待つ上限（アプリを開くのが少し遅れたとき） */
export const SCHEDULE_GRACE_MS = 15 * 60_000
/** 依頼の長さの上限 */
export const SCHEDULE_TEXT_MAX = 4000
/** 0.6.42：1日の時刻の数の上限（1時間ごとで 24） */
export const SCHEDULE_TIMES_MAX = 24
/** 0.6.42：残す履歴の数 */
export const SCHEDULE_HISTORY_MAX = 20
export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6]
/** 0.8.46：1つの会話の予定の数の上限 */
export const SCHEDULES_MAX = 10
/** 0.8.46：予定の名前の長さの上限 */
export const SCHEDULE_NAME_MAX = 60
/** 0.8.46：1回に渡すメールの数の上限（Rust の MAX_LIST と同じ）と、決めないときの数 */
export const SCHEDULE_MAIL_MAX = 30
export const SCHEDULE_MAIL_DEFAULT = 20
/** 0.8.46：初めての回に、さかのぼって読む長さ */
export const SCHEDULE_MAIL_FIRST_MS = 24 * 3600_000
/** 0.8.46：1通ぶんの本文の上限（字数）。全部で 30 通 × 1500 字まで */
export const SCHEDULE_MAIL_TEXT_MAX = 1500
const SCHEDULE_MAIL_SEEN_MAX = 500

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/
const REASONS: ScheduleSkip[] = ['busy', 'google', 'blocked', 'integrate', 'nomail', 'mail']

/** 時刻の並びを整える（形の違うものを外し、重なりを消して、早い順に） */
export function cleanTimes(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : []
  return [...new Set(list.filter((x): x is string => typeof x === 'string' && TIME_RE.test(x)))].sort().slice(0, SCHEDULE_TIMES_MAX)
}

/** 0.6.42：start から hours 時間ごとの時刻（その日のうち。23:59 まで） */
export function everyHours(start: string, hours: number): string[] {
  if (!TIME_RE.test(start) || !Number.isInteger(hours) || hours < 1 || hours > 23) return TIME_RE.test(start) ? [start] : []
  const [h, m] = start.split(':').map(Number)
  const out: string[] = []
  for (let x = h; x < 24; x += hours) out.push(`${String(x).padStart(2, '0')}:${String(m).padStart(2, '0')}`)
  return out.slice(0, SCHEDULE_TIMES_MAX)
}

const parseRun = (raw: unknown): ScheduleRun | undefined => {
  if (!raw || typeof raw !== 'object') return undefined
  const l = raw as Record<string, unknown>
  if (typeof l.at !== 'number' || !Number.isFinite(l.at) || (l.result !== 'started' && l.result !== 'skipped')) return undefined
  return {
    at: l.at,
    result: l.result,
    ...(REASONS.includes(l.reason as ScheduleSkip) ? { reason: l.reason as ScheduleSkip } : {}),
    ...(l.manual === true ? { manual: true } : {}),
    ...(typeof l.convId === 'string' && l.convId.length <= 100 ? { convId: l.convId } : {}),
    ...(typeof l.mails === 'number' && Number.isInteger(l.mails) && l.mails >= 0 ? { mails: Math.min(l.mails, SCHEDULE_MAIL_MAX) } : {}),
    ...(typeof l.error === 'string' && l.error.trim() ? { error: l.error.slice(0, 200) } : {}),
  }
}

/** 0.8.46：メールの設定（形が違えば undefined） */
export function normalizeScheduleMail(raw: unknown): ScheduleMail | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const m = raw as Record<string, unknown>
  if (typeof m.mailboxId !== 'string' || !m.mailboxId.trim() || m.mailboxId.length > 100) return undefined
  const max = typeof m.max === 'number' && Number.isInteger(m.max) ? Math.min(Math.max(m.max, 1), SCHEDULE_MAIL_MAX) : SCHEDULE_MAIL_DEFAULT
  return { mailboxId: m.mailboxId, max, skipEmpty: m.skipEmpty !== false }
}

/** 保存してあった（または画面から来た）ものを、使える形にする。形が違えば undefined。id が無いものは fallbackId（0.8.45 までの予定は 'main'） */
export function normalizeSchedule(raw: unknown, fallbackId = 'main'): Schedule | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const text = typeof r.text === 'string' ? r.text.slice(0, SCHEDULE_TEXT_MAX) : ''
  // 0.6.41 までの形（time の1つだけ）も読む
  const times = Array.isArray(r.times) ? cleanTimes(r.times) : cleanTimes([r.time])
  if (times.length === 0) return undefined
  const days = Array.isArray(r.days) ? [...new Set(r.days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : []
  const lastSlot = typeof r.lastSlot === 'number' && Number.isFinite(r.lastSlot) ? r.lastSlot : undefined
  const last = parseRun(r.last)
  const history = (Array.isArray(r.history) ? r.history : []).map(parseRun).filter((x): x is ScheduleRun => !!x).slice(0, SCHEDULE_HISTORY_MAX)
  const name = typeof r.name === 'string' ? r.name.replace(/[\r\n]+/g, ' ').trim().slice(0, SCHEDULE_NAME_MAX) : ''
  const mail = normalizeScheduleMail(r.mail)
  const mailSince = typeof r.mailSince === 'number' && Number.isFinite(r.mailSince) ? r.mailSince : undefined
  const mailSeen = Array.isArray(r.mailSeen) ? r.mailSeen.filter((n): n is number => Number.isInteger(n) && n > 0).slice(0, SCHEDULE_MAIL_SEEN_MAX) : []
  return {
    id: typeof r.id === 'string' && ID_RE.test(r.id) ? r.id : fallbackId,
    ...(name ? { name } : {}),
    enabled: r.enabled === true && text.trim() !== '' && days.length > 0,
    text,
    times,
    days,
    ...(r.target === 'new' ? { target: 'new' as const } : {}),
    ...(r.autoApprove === true ? { autoApprove: true } : {}),
    ...(lastSlot !== undefined ? { lastSlot } : {}),
    ...(last ? { last: { at: last.at, result: last.result, ...(last.reason ? { reason: last.reason } : {}), ...(last.error ? { error: last.error } : {}) } } : {}),
    ...(history.length > 0 ? { history } : {}),
    ...(mail ? { mail } : {}),
    ...(mailSince !== undefined ? { mailSince } : {}),
    ...(mailSeen.length > 0 ? { mailSeen } : {}),
  }
}

/**
 * 0.8.46：会話の予定の並び。0.8.45 までの1つだけの予定（legacy）は、id 'main' の1つにする。
 * 形の違うものを外し、id の重なりを消して、SCHEDULES_MAX 個まで
 */
export function normalizeSchedules(raw: unknown, legacy?: unknown): Schedule[] {
  const list = Array.isArray(raw) ? raw : legacy !== undefined ? [legacy] : []
  const out: Schedule[] = []
  list.forEach((item, i) => {
    const s = normalizeSchedule(item, i === 0 ? 'main' : `s${i + 1}`)
    if (!s || out.length >= SCHEDULES_MAX) return
    let id = s.id
    for (let n = 2; out.some((x) => x.id === id); n++) id = `${s.id}-${n}`
    out.push({ ...s, id })
  })
  return out
}

/** 0.8.46：新しい予定の id（その会話で、まだ使っていないもの） */
export function newScheduleId(list: Schedule[], random: () => string): string {
  for (;;) {
    const id = `s${random()}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
    if (ID_RE.test(id) && !list.some((s) => s.id === id)) return id
  }
}

/** 0.8.46：一覧に出す名前（名前か、依頼の1行目） */
export function scheduleLabel(s: Pick<Schedule, 'name' | 'text'>): string {
  return s.name?.trim() || s.text.trim().split('\n')[0].slice(0, SCHEDULE_NAME_MAX)
}

/** 0.8.46：次の回で、メールを読む始まり（エポックからの秒）。初めては 24 時間前から */
export function mailSinceSec(s: Pick<Schedule, 'mailSince'>, now: number): number {
  return Math.floor((s.mailSince ?? now - SCHEDULE_MAIL_FIRST_MS) / 1000)
}

/** 0.8.46：メールを渡したあと。次の回は、いまより後のものを読む。渡した UID は、同じ日に2回渡さないよう覚える */
export function markMailed(s: Schedule, uids: number[], now: number): Schedule {
  return { ...s, mailSince: now, mailSeen: [...uids, ...(s.mailSeen ?? []).filter((u) => !uids.includes(u))].slice(0, SCHEDULE_MAIL_SEEN_MAX) }
}

/** 0.8.46：予定の時間に読んだメール（Rust の list_mail の答え） */
export interface ScheduleMailItem {
  uid: number
  at: number
  from: string
  subject: string
  text: string
}

/** 0.8.46：依頼に、読んだメールを添える（外から来た文として、囲んで渡す） */
export function scheduleMailText(
  text: string,
  items: ScheduleMailItem[],
  heads: { title: (n: number) => string; none: string; note: string; item: (i: number, from: string, subject: string, when: string) => string },
  when: (ms: number) => string,
): string {
  const strip = (x: string): string => x.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  const parts = [text.trim(), '', heads.title(items.length)]
  if (items.length === 0) {
    parts.push(heads.none)
    return parts.join('\n')
  }
  parts.push(heads.note)
  items.forEach((m, i) => {
    parts.push('', heads.item(i + 1, strip(m.from).slice(0, 200), strip(m.subject).replace(/[\r\n]+/g, ' ').slice(0, 300), when(m.at * 1000)))
    const body = strip(m.text).trim().slice(0, SCHEDULE_MAIL_TEXT_MAX)
    if (body) {
      const f = fence(body)
      parts.push(f, body, f)
    }
  })
  return parts.join('\n')
}

/** 0.6.42：1回ぶんを、最後の回と履歴に残す */
export function recordRun(s: Schedule, run: ScheduleRun): Schedule {
  return { ...s, last: { at: run.at, result: run.result, ...(run.reason ? { reason: run.reason } : {}), ...(run.error ? { error: run.error } : {}) }, history: [run, ...(s.history ?? [])].slice(0, SCHEDULE_HISTORY_MAX) }
}

/** その日の、決めた時刻（ミリ秒。この PC の時刻。早い順） */
function slotsOn(day: Date, times: string[]): number[] {
  return times.map((time) => {
    const [h, m] = time.split(':').map(Number)
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0).getTime()
  })
}

/** いま動かす回（その回の時刻）。無ければ undefined。待つ上限の中に回がいくつもあれば、いちばん新しい回だけ */
export function dueSlot(s: Schedule, now: number): number | undefined {
  if (!s.enabled) return undefined
  const today = new Date(now)
  if (!s.days.includes(today.getDay())) return undefined
  const due = slotsOn(today, s.times).filter((slot) => now >= slot && now - slot <= SCHEDULE_GRACE_MS && (s.lastSlot === undefined || slot > s.lastSlot))
  return due.at(-1)
}

/** 今日の回の時刻を、もう過ぎているなら、そのいちばん新しい回（決めたときに、扱ったことにする。すぐには動かさない） */
export function passedSlot(s: Pick<Schedule, 'times' | 'days'>, now: number): number | undefined {
  const today = new Date(now)
  if (!s.days.includes(today.getDay())) return undefined
  return slotsOn(today, s.times)
    .filter((slot) => now >= slot)
    .at(-1)
}

/** 次に動く時刻（画面に出す）。8 日先までに無ければ undefined */
export function nextRun(s: Schedule, now: number): number | undefined {
  if (!s.enabled) return undefined
  const base = new Date(now)
  for (let i = 0; i < 8; i++) {
    const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i)
    if (!s.days.includes(day.getDay())) continue
    for (const slot of slotsOn(day, s.times)) {
      const fresh = s.lastSlot === undefined || slot > s.lastSlot
      if (slot > now && fresh) return slot
      // 今日の回で、まだ扱っていなくて、待つ上限の中なら、それ
      if (i === 0 && slot <= now && now - slot <= SCHEDULE_GRACE_MS && fresh && dueSlot(s, now) === slot) return slot
    }
  }
  return undefined
}

const busy = (conv: Conversation): boolean => conv.runs.some((r) => isRunOpen(r.status)) || (conv.approvals ?? []).length > 0 || !!conv.askIntegrate

/**
 * 動かさない訳（無ければ undefined）。blocked は、送れない（席にキーが無い・モデルが無い など）。
 * integrate は、マネージャー型で、取り込んでいない前の実行がある（送ると「取り込みますか？」で止まるので、動かさない）。
 * 0.6.42：新しい会話で動かすときは、前の回の会話（prev）がまだ動いている・答えを待っているときに見送る（取り込みは、その会話ごと）
 */
export function scheduleSkip(conv: Conversation, blocked: boolean, unintegrated: boolean, prev?: Conversation, target?: 'here' | 'new'): Exclude<ScheduleSkip, 'nomail' | 'mail'> | undefined {
  // 0.6.31：Gemini CLI の席（規約違反のおそれ）があるときだけ飛ばす。Antigravity CLI の席は、今の規約で許されている使い方なので、予約でも動かす
  if (conv.seats.some((seat) => { const kind = cliKindOf(seat); return kind !== undefined && isGoogleOptInCliKind(kind) })) return 'google'
  // 0.6.65：出来事で動かすときも、同じ決まり（送る先は、その設定から）
  const toNew = target === 'new'
  if (toNew ? !!prev && busy(prev) : busy(conv)) return 'busy'
  if (!toNew && unintegrated) return 'integrate'
  if (blocked) return 'blocked'
  return undefined
}

/** 0.6.42：画面から送る予定の形（0.6.41 までの time の1つだけ、も受け付ける） */
export interface ScheduleInput {
  /** 0.8.46：名前 */
  name?: string
  enabled: boolean
  text: string
  times?: string[]
  time?: string
  days: number[]
  target?: 'here' | 'new'
  autoApprove?: boolean
  /** 0.8.46：その時間に読むメール（無ければ読まない） */
  mail?: ScheduleMail
}
