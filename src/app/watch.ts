import { fence, readIssueList, type IssueItem } from './issues'

// 0.6.65：出来事で動かす（会話ごとに1つ）。決まった送り主のメール・新しい Issue・CI の失敗を、アプリが決まった間隔で確かめ、
// 見つけたら、決めた依頼に、その出来事の中身を添えて、その会話に送る（決まった時間の回と同じ流れ。人は見ていない）。
// - 確かめるのは、アプリが動いているときだけ。読むだけ（メールは既読にしない。GitHub は、つないだ MCP の読む道具だけ）
// - 初めて確かめたときは、今あるものを見ただけにする（決める前の出来事では動かない）
// - 動かせないとき（前の実行が動いている など）は、見たことにしない。次に確かめたときに、もう一度試す（出来事を落とさない）
// - 1回に渡す出来事は WATCH_EVENTS_MAX まで。残りは、次の回に渡す
// - 出来事の中身は、外から来た文。データとして渡し、その中の指示には従わないよう書き添える

export type WatchKind = 'mail' | 'issue' | 'ci'
export const WATCH_KINDS: WatchKind[] = ['mail', 'issue', 'ci']
/** CI の実行の一覧を読む、GitHub の MCP の道具（actions の道具のまとまり。method: list_workflow_runs） */
export const CI_TOOL = 'actions_list'

export interface Watch {
  enabled: boolean
  kind: WatchKind
  /** 送る依頼（出来事の中身は、アプリが後ろに足す） */
  text: string
  /** mail：保管したログインの受け箱 */
  mailboxId?: string
  /** mail：送り主（住所そのものか、ドメイン） */
  sender?: string
  /** mail：件名に、この言葉があるものだけ（空なら全部） */
  subject?: string
  /** issue：このラベルが付いたものだけ（空なら全部） */
  label?: string
  /** ci：このブランチの実行だけ（空なら全部） */
  branch?: string
  /** 送る先。here＝この会話（続きとして）／new＝毎回、同じ設定の新しい会話 */
  target?: 'here' | 'new'
  /** 計画を、人を待たずに承認する（マネージャー型・並列のとき） */
  autoApprove?: boolean
  /** 初めて確かめた時刻（ミリ秒）。これより前の出来事では動かない */
  primedAt?: number
  /** issue：初めて確かめたときの、いちばん大きい番号（これより大きいものだけが新しい） */
  floor?: number
  /** 渡した出来事の鍵（新しい順。WATCH_SEEN_MAX 件まで） */
  seen?: string[]
  /** 最後に確かめた時刻 */
  checkedAt?: number
  /** 確かめられなかった訳（画面に出す） */
  error?: string
  /** 出来事はあったが、動かせずに待っている訳 */
  waiting?: WatchSkip
  /** 回の履歴（新しい順） */
  history?: WatchRun[]
}

export type WatchSkip = 'busy' | 'google' | 'blocked' | 'integrate'

export interface WatchRun {
  at: number
  /** 渡した出来事の題（WATCH_EVENTS_MAX まで） */
  events: string[]
  /** 新しい会話で動かしたときの、その会話 */
  convId?: string
}

/** 見つけた出来事 */
export interface WatchEvent {
  key: string
  title: string
  url?: string
  /** 本文（外から来た文） */
  body?: string
  /** 起きた時刻（ミリ秒） */
  at?: number
  /** issue の番号 */
  n?: number
}

/** 確かめる間隔 */
export const WATCH_TICK_MS = 5 * 60_000
/** 1回に渡す出来事の数 */
export const WATCH_EVENTS_MAX = 5
export const WATCH_SEEN_MAX = 200
export const WATCH_HISTORY_MAX = 20
export const WATCH_TEXT_MAX = 4000
const SKIPS: WatchSkip[] = ['busy', 'google', 'blocked', 'integrate']
/** 出来事1つの本文の上限（字数） */
const BODY_MAX = 3000

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
/** 制御文字（改行とタブのほか）を落とす */
const clean = (s: string): string => Array.from(s).filter((c) => c === '\n' || c === '\t' || c >= ' ').join('')

/** 画面から来た形 */
export interface WatchInput {
  enabled: boolean
  kind: WatchKind
  text: string
  mailboxId?: string
  sender?: string
  subject?: string
  label?: string
  branch?: string
  target?: 'here' | 'new'
  autoApprove?: boolean
}

/** 決めるのに足りないもの（無ければ undefined） */
export function watchProblem(w: Pick<Watch, 'kind' | 'text' | 'mailboxId' | 'sender'>): 'text' | 'mailbox' | 'sender' | undefined {
  if (!w.text.trim()) return 'text'
  if (w.kind === 'mail' && !w.mailboxId) return 'mailbox'
  if (w.kind === 'mail' && !validSender(w.sender ?? '')) return 'sender'
  return undefined
}

/** 送り主：住所（a@b.c）かドメイン（b.c）。空白・引用符・制御文字は使えない */
export const validSender = (s: string): boolean => /^([^\s@"\\]+@)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(s.trim())

const parseRun = (raw: unknown): WatchRun | undefined => {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return undefined
  const events = (Array.isArray(r.events) ? r.events : []).filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 200)).slice(0, WATCH_EVENTS_MAX)
  return { at: r.at, events, ...(typeof r.convId === 'string' && r.convId.length <= 100 ? { convId: r.convId } : {}) }
}

/** 保存してあった（か、画面から来た）ものを、使える形にする。形が違えば undefined */
export function normalizeWatch(raw: unknown): Watch | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const kind = WATCH_KINDS.find((k) => k === r.kind)
  if (!kind) return undefined
  const text = typeof r.text === 'string' ? r.text.slice(0, WATCH_TEXT_MAX) : ''
  const mailboxId = kind === 'mail' ? str(r.mailboxId, 100) : ''
  const sender = kind === 'mail' ? str(r.sender, 200) : ''
  const subject = kind === 'mail' ? str(r.subject, 100) : ''
  const label = kind === 'issue' ? str(r.label, 100) : ''
  const branch = kind === 'ci' ? str(r.branch, 200) : ''
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const seen = (Array.isArray(r.seen) ? r.seen : []).filter((x): x is string => typeof x === 'string' && x.length <= 100).slice(0, WATCH_SEEN_MAX)
  const history = (Array.isArray(r.history) ? r.history : []).map(parseRun).filter((x): x is WatchRun => !!x).slice(0, WATCH_HISTORY_MAX)
  const w: Watch = {
    enabled: false,
    kind,
    text,
    ...(mailboxId ? { mailboxId } : {}),
    ...(sender ? { sender } : {}),
    ...(subject ? { subject } : {}),
    ...(label ? { label } : {}),
    ...(branch ? { branch } : {}),
    ...(r.target === 'new' ? { target: 'new' as const } : {}),
    ...(r.autoApprove === true ? { autoApprove: true } : {}),
    ...(num(r.primedAt) !== undefined ? { primedAt: num(r.primedAt) } : {}),
    ...(num(r.floor) !== undefined ? { floor: num(r.floor) } : {}),
    ...(seen.length > 0 ? { seen } : {}),
    ...(num(r.checkedAt) !== undefined ? { checkedAt: num(r.checkedAt) } : {}),
    ...(typeof r.error === 'string' && r.error ? { error: r.error.slice(0, 300) } : {}),
    ...(SKIPS.includes(r.waiting as WatchSkip) ? { waiting: r.waiting as WatchSkip } : {}),
    ...(history.length > 0 ? { history } : {}),
  }
  return { ...w, enabled: r.enabled === true && !watchProblem(w) }
}

/**
 * 画面で決め直した形を、前のものに当てる。確かめる先（種類・受け箱・送り主・件名・ラベル・ブランチ）が変わったら、
 * 見たものを忘れて、もう一度「初めて」から（新しい先の、今あるものでは動かない）
 */
export function applyWatchInput(prev: Watch | undefined, input: unknown): Watch | undefined {
  const next = normalizeWatch(input)
  if (!next) return undefined
  const same = !!prev && (['kind', 'mailboxId', 'sender', 'subject', 'label', 'branch'] as const).every((k) => (prev[k] ?? '') === (next[k] ?? ''))
  const base: Watch = {
    enabled: next.enabled,
    kind: next.kind,
    text: next.text,
    ...(next.mailboxId ? { mailboxId: next.mailboxId } : {}),
    ...(next.sender ? { sender: next.sender } : {}),
    ...(next.subject ? { subject: next.subject } : {}),
    ...(next.label ? { label: next.label } : {}),
    ...(next.branch ? { branch: next.branch } : {}),
    ...(next.target ? { target: next.target } : {}),
    ...(next.autoApprove ? { autoApprove: true } : {}),
    ...(prev?.history ? { history: prev.history } : {}),
  }
  if (!same || !prev) return base
  return {
    ...base,
    ...(prev.primedAt !== undefined ? { primedAt: prev.primedAt } : {}),
    ...(prev.floor !== undefined ? { floor: prev.floor } : {}),
    ...(prev.seen ? { seen: prev.seen } : {}),
    ...(prev.checkedAt !== undefined ? { checkedAt: prev.checkedAt } : {}),
  }
}

/** 初めて確かめたとき：今あるものを、見たことにする（動かない） */
export function primeWatch(w: Watch, events: WatchEvent[], now: number): Watch {
  const floor = Math.max(0, ...events.map((e) => e.n ?? 0))
  return { ...w, primedAt: now, ...(w.kind === 'issue' ? { floor } : {}), seen: events.map((e) => e.key).slice(0, WATCH_SEEN_MAX), checkedAt: now, error: undefined, waiting: undefined }
}

/** まだ渡していない、新しい出来事（古い順） */
export function freshEvents(w: Watch, events: WatchEvent[]): WatchEvent[] {
  const seen = new Set(w.seen ?? [])
  return events
    .filter((e) => !seen.has(e.key))
    .filter((e) => (w.kind === 'issue' ? (e.n ?? 0) > (w.floor ?? 0) : e.at === undefined || w.primedAt === undefined || e.at >= w.primedAt))
    .sort((a, b) => (a.at ?? a.n ?? 0) - (b.at ?? b.n ?? 0))
}

/** 出来事を渡した：見たことにして、履歴に残す */
export function markWatched(w: Watch, events: WatchEvent[], now: number, convId?: string): Watch {
  const run: WatchRun = { at: now, events: events.map((e) => e.title.slice(0, 200)).slice(0, WATCH_EVENTS_MAX), ...(convId ? { convId } : {}) }
  return {
    ...w,
    seen: [...events.map((e) => e.key), ...(w.seen ?? [])].slice(0, WATCH_SEEN_MAX),
    history: [run, ...(w.history ?? [])].slice(0, WATCH_HISTORY_MAX),
    checkedAt: now,
    error: undefined,
    waiting: undefined,
  }
}

/** 送る文：決めた依頼と、出来事の中身（外から来た文として囲む） */
export function watchText(w: Watch, events: WatchEvent[], heads: { title: string; note: string; event: (i: number, title: string) => string }): string {
  const parts = [w.text.trim(), '', heads.title, heads.note]
  events.forEach((e, i) => {
    parts.push('', heads.event(i + 1, e.title))
    if (e.url) parts.push(e.url)
    const body = clean(e.body ?? '').trim().slice(0, BODY_MAX)
    if (body) {
      const f = fence(body)
      parts.push(f, body, f)
    }
  })
  return parts.join('\n')
}

// ---- 見つけたものを、出来事にする ----

/** メール（Rust の list_mail の答え） */
export interface MailItem {
  uid: number
  at: number
  from: string
  subject: string
  text: string
}

export function mailEvents(items: MailItem[], subjectWord: string | undefined, label: (from: string, subject: string) => string): WatchEvent[] {
  const word = (subjectWord ?? '').trim().toLowerCase()
  return items
    .filter((m) => !word || m.subject.toLowerCase().includes(word))
    .map((m) => ({ key: `mail:${m.uid}:${m.at}`, title: clean(label(m.from, m.subject)).slice(0, 300), body: m.text, at: m.at * 1000 }))
}

/** Issue（list_issues の答え。開いているものだけ） */
export function issueEvents(text: string, label: string | undefined): WatchEvent[] | undefined {
  const items = readIssueList(text)
  if (!items) return undefined
  const want = (label ?? '').trim().toLowerCase()
  return items.filter((i: IssueItem) => !want || i.labels.some((l) => l.toLowerCase() === want)).map((i) => ({ key: `issue:${i.number}`, title: `#${i.number} ${i.title}`, ...(i.url ? { url: i.url } : {}), n: i.number }))
}

/** 失敗とみなす CI の結果 */
const FAILED = new Set(['failure', 'timed_out', 'startup_failure'])

/** CI の実行の一覧（actions_list の list_workflow_runs の答え）。失敗して終わったものだけ。読めなければ undefined */
export function ciEvents(text: string, branch: string | undefined): WatchEvent[] | undefined {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return undefined
  }
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  const list = Array.isArray(v) ? v : Array.isArray(o.workflow_runs) ? o.workflow_runs : Array.isArray(o.runs) ? o.runs : undefined
  if (!list) return undefined
  const want = (branch ?? '').trim()
  const out: WatchEvent[] = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const id = typeof r.id === 'number' || typeof r.id === 'string' ? String(r.id) : ''
    const conclusion = str(r.conclusion, 40).toLowerCase()
    const head = str(r.head_branch, 200)
    if (!id || !FAILED.has(conclusion) || (want && head !== want)) continue
    const name = clean(str(r.name, 200) || str(r.display_title, 200) || 'CI')
    const when = Date.parse(str(r.updated_at, 40) || str(r.created_at, 40))
    const url = str(r.html_url, 500)
    out.push({
      key: `ci:${id}`,
      title: `${name}（${head || '—'}・${conclusion}）`,
      ...(/^https:\/\//.test(url) ? { url } : {}),
      ...(Number.isFinite(when) ? { at: when } : {}),
      ...(str(r.display_title, 300) ? { body: str(r.display_title, 300) } : {}),
    })
  }
  return out
}
