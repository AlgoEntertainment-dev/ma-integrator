// 0.6.8（A4・ISSUES 297）：形が壊れた会話のファイルを、読めるところだけ使える形に整える。
// ファイルは書き換えない（ここで整えたものは、画面に出すためのもの。人が、その会話で何かをしたときだけ、ふつうに保存される）。
// 足りない数は 0、足りない文字は空、足りない一覧は空にする。id が無いもの（会話・発言・実行・席）は、指し示せないので外す。
import { DEFAULT_MODE } from '../engine/presets'
import { t } from '../i18n'
import type { Entry, EntryKind, EntryStatus, ModeConfig, Seat, Usage } from '../engine'
import type { Conversation, RunRecord } from './types'
import { normalizeConvLimits } from './limits'
import { normalizeSchedules } from './schedule'
import { normalizeWatch } from './watch'
import { QUEUE_MAX } from './queue'

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const objList = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : [])
/** id（文字）を持つものだけを残す */
const withId = (v: unknown): Obj[] => objList(v).filter((x) => typeof x.id === 'string' && x.id !== '')

const ENTRY_KINDS: EntryKind[] = ['message', 'summary', 'plan', 'task', 'review', 'report']
const ENTRY_STATUSES: EntryStatus[] = ['streaming', 'done', 'error', 'aborted']
const RUN_STATUSES = ['running', 'awaiting_approval', 'awaiting_decision', 'interrupted', 'completed', 'stopped', 'budget_exceeded', 'failed']
const MODES = ['single', 'parallel', 'debate', 'parallel_debate', 'pipeline', 'manager']

/** 数の欄（あるときだけ）を、数でなければ外す */
function keepNumbers(o: Obj, keys: string[]): void {
  for (const k of keys) if (k in o && optNum(o[k]) === undefined) delete o[k]
}
/** 文字の欄（あるときだけ）を、文字でなければ外す */
function keepStrings(o: Obj, keys: string[]): void {
  for (const k of keys) if (k in o && optStr(o[k]) === undefined) delete o[k]
}
/** 一覧の欄（あるときだけ）を、一覧でなければ外す。中は、ふつうのもの（オブジェクト）か文字だけ */
function keepLists(o: Obj, keys: string[], of: 'obj' | 'str'): void {
  for (const k of keys) {
    if (!(k in o)) continue
    if (!Array.isArray(o[k])) delete o[k]
    else o[k] = of === 'obj' ? objList(o[k]) : strList(o[k])
  }
}
/** ふつうのもの（オブジェクト）の欄（あるときだけ）を、そうでなければ外す */
function keepObjects(o: Obj, keys: string[]): void {
  for (const k of keys) if (k in o && !isObj(o[k])) delete o[k]
}

function repairUsage(v: unknown): Usage | undefined {
  if (!isObj(v)) return undefined
  const u: Usage = { promptTokens: num(v.promptTokens), completionTokens: num(v.completionTokens) }
  const read = optNum(v.cacheReadTokens)
  const write = optNum(v.cacheWriteTokens)
  if (read !== undefined) u.cacheReadTokens = read
  if (write !== undefined) u.cacheWriteTokens = write
  return u
}

function repairSeat(raw: Obj): Seat {
  const s: Obj = { ...raw, name: str(raw.name), providerId: str(raw.providerId), modelId: str(raw.modelId) }
  keepStrings(s, ['role'])
  keepLists(s, ['tools'], 'str')
  keepObjects(s, ['switchedFrom'])
  return s as unknown as Seat
}

function repairEntry(raw: Obj): Entry {
  const e: Obj = {
    ...raw,
    runId: str(raw.runId),
    seatId: typeof raw.seatId === 'string' ? raw.seatId : null,
    speakerName: str(raw.speakerName),
    kind: ENTRY_KINDS.includes(raw.kind as EntryKind) ? raw.kind : 'message',
    status: ENTRY_STATUSES.includes(raw.status as EntryStatus) ? raw.status : 'done',
    content: typeof raw.content === 'string' ? raw.content : raw.content === undefined || raw.content === null ? '' : safeText(raw.content),
    createdAt: num(raw.createdAt),
  }
  if ('usage' in e) {
    const u = repairUsage(e.usage)
    if (u) e.usage = u
    else delete e.usage
  }
  keepNumbers(e, ['costUsd', 'outputCap', 'latencyMs', 'retries', 'emptyNudges', 'wastedCostUsd', 'searchCount', 'searchCostUsd', 'round', 'attempt'])
  keepStrings(e, ['modelId', 'providerId', 'stepId', 'taskId', 'error', 'searchSuggestions', 'to', 'delivery'])
  keepLists(e, ['tools', 'attachments', 'sources'], 'obj')
  keepLists(e, ['retryNotes', 'searchQueries', 'shots'], 'str')
  keepObjects(e, ['promptView', 'agentUsage', 'agentImages', 'limitWarning', 'quota'])
  if ('tools' in e) e.tools = withId(e.tools).map((t) => ({ ...t, name: str(t.name), title: str(t.title, str(t.name)), group: str(t.group), input: str(t.input) }))
  if ('attachments' in e) e.attachments = withId(e.attachments).map((a) => ({ ...a, name: str(a.name), mime: str(a.mime), size: num(a.size) }))
  if ('sources' in e) e.sources = objList(e.sources).filter((s) => typeof s.url === 'string')
  if ('agent' in e) {
    const a = e.agent
    if (isObj(a)) e.agent = { ...a, kind: str(a.kind), branch: str(a.branch), files: strList(a.files), additions: num(a.additions), deletions: num(a.deletions) }
    else delete e.agent
  }
  if (isObj(e.agentImages)) e.agentImages = { ...e.agentImages, count: num(e.agentImages.count) }
  return e as unknown as Entry
}

function repairRun(raw: Obj): RunRecord {
  const est = isObj(raw.plannedCalls) ? raw.plannedCalls : {}
  const r: Obj = {
    ...raw,
    mode: MODES.includes(raw.mode as string) ? raw.mode : 'single',
    status: RUN_STATUSES.includes(raw.status as string) ? raw.status : 'failed',
    startedAt: num(raw.startedAt),
    plannedCalls: { min: num(est.min), max: num(est.max) },
  }
  keepNumbers(r, ['planRev', 'endedAt', 'waitedMs', 'waitingSince'])
  keepStrings(r, ['error', 'unintegratedPrev', 'seatRun'])
  keepObjects(r, ['plan', 'budgetBlock', 'integration', 'pr', 'compare', 'bench', 'finishing', 'noteDelta', 'amendAsk', 'planError'])
  keepLists(r, ['previous', 'noteHumanStart'], 'str')
  if ('board' in r) {
    // 作業ボードの1件は、id ではなく taskId で指す
    if (Array.isArray(r.board)) r.board = objList(r.board).filter((b) => typeof b.taskId === 'string').map((b) => ({ ...b, attempts: num(b.attempts) }))
    else delete r.board
  }
  if (isObj(r.plan) && !Array.isArray(r.plan.tasks)) r.plan = { ...r.plan, tasks: [] }
  return r as unknown as RunRecord
}

function repairMode(v: unknown): ModeConfig {
  if (!isObj(v)) return { ...DEFAULT_MODE }
  return {
    ...DEFAULT_MODE,
    ...v,
    parallel: v.parallel === true,
    debate: v.debate === true,
    roles: v.roles === 'pipeline' || v.roles === 'manager' ? v.roles : 'off',
    rounds: num(v.rounds, DEFAULT_MODE.rounds),
    summarizerSeatId: typeof v.summarizerSeatId === 'string' ? v.summarizerSeatId : null,
    managerSeatId: typeof v.managerSeatId === 'string' ? v.managerSeatId : null,
    maxRejects: num(v.maxRejects, DEFAULT_MODE.maxRejects),
  } as ModeConfig
}

function safeText(v: unknown): string {
  try {
    return JSON.stringify(v) ?? ''
  } catch {
    return ''
  }
}

/**
 * 保存してあった会話を、使える形に整える。id が無いもの（会話として指し示せないもの）は null。
 * 壊れていないものは、中身を変えない（同じ形のものを返す）。
 */
export function repairConversation(raw: unknown, defaultBudgetUsd: number): Conversation | null {
  if (!isObj(raw) || typeof raw.id !== 'string' || raw.id === '') return null
  const c: Obj = {
    ...raw,
    // 題名が無ければ、新しい会話と同じ「無題」にする（一覧で、空の行にしない）
    title: typeof raw.title === 'string' && raw.title !== '' ? raw.title : t.sidebar.untitled,
    createdAt: num(raw.createdAt),
    updatedAt: num(raw.updatedAt, num(raw.createdAt)),
    seats: withId(raw.seats).map(repairSeat),
    mode: repairMode(raw.mode),
    budgetUsd: num(raw.budgetUsd, defaultBudgetUsd),
    ...(normalizeConvLimits(raw.limits) ? { limits: normalizeConvLimits(raw.limits) } : {}),
    entries: withId(raw.entries).map(repairEntry),
    runs: withId(raw.runs).map(repairRun),
  }
  if ('bench' in c) {
    if (Array.isArray(c.bench)) c.bench = withId(c.bench).map(repairSeat)
    else delete c.bench
  }
  keepLists(c, ['comparisons', 'approvals', 'memory', 'docs', 'images'], 'obj')
  for (const k of ['approvals', 'docs', 'images', 'comparisons']) if (k in c) c[k] = withId(c[k])
  if ('docs' in c) c.docs = objList(c.docs).map((d) => ({ ...d, title: str(d.title), content: str(d.content) }))
  if ('images' in c) c.images = objList(c.images).filter((i) => isObj(i.file) && typeof i.file.id === 'string')
  keepObjects(c, ['workspace', 'askIntegrate', 'note'])
  // 0.6.36：あとで送る依頼（形が違うものは外す。読み込んだときは「いま」の印を外す：止めたあとに送る相手が、もう無い）
  if ('queued' in c) {
    const queued = objList(c.queued)
      .filter((q) => typeof q.id === 'string' && typeof q.text === 'string' && q.text.trim() !== '')
      .map((q) => ({ id: q.id as string, text: (q.text as string).slice(0, 4000), at: num(q.at) }))
      .slice(0, QUEUE_MAX)
    if (queued.length > 0) c.queued = queued
    else delete c.queued
  }
  // 0.6.24：決まった時間に動かす（形が違えば外す）。0.8.46：いくつも持てる。0.8.45 までの1つだけの予定は、id 'main' の1つにする
  if ('schedules' in c || 'schedule' in c) {
    const schedules = normalizeSchedules(c.schedules, c.schedule)
    delete c.schedule
    if (schedules.length > 0) c.schedules = schedules
    else delete c.schedules
  }
  if ('watch' in c) {
    const watch = normalizeWatch(c.watch)
    if (watch) c.watch = watch
    else delete c.watch
  }
  if (isObj(c.workspace) && typeof c.workspace.path !== 'string') delete c.workspace
  // 0.6.42：一覧での置き場所（形が違えば外す）
  if ('shelf' in c) {
    const s = isObj(c.shelf) ? c.shelf : undefined
    if (s && (s.kind === 'later' || s.kind === 'done')) c.shelf = { kind: s.kind, at: num(s.at), ...(s.auto === 'merged' || s.auto === 'closed' ? { auto: s.auto } : {}) }
    else delete c.shelf
  }
  return c as unknown as Conversation
}
