import { MEDIA_NEEDS, isEngineNeed, normalizeNeed, normalizeSite, type ImageChoice, type MediaNeed, type SeatCard } from './team'
import type { AttachmentRef, Entry, Seat, Strictness } from './types'

/** 計画の1タスク。作業者に渡るのは instruction / doneCriteria と、先行タスクの成果物と、attachments に名前を書いた添付だけ。 */
export interface PlanTask {
  id: string
  /** 担当の席 */
  seatId: string
  /** 指示書 */
  instruction: string
  /** 完成の条件 */
  doneCriteria: string
  /** 先に終わっている必要があるタスクの id */
  dependsOn: string[]
  /** このタスクの作業者に渡す、ユーザーの添付の名前（マネージャーが計画で決める。無ければ、渡さない） */
  attachments?: string[]
  /** この作業に要る機能（files・image・docs・web・network・mcp:サーバーの名前）。マネージャーが計画で書く */
  needs?: string[]
  /** 承認の画面で、人が外した機能（needs のうち、許さないもの。network・mcp:名前）。外すと、その作業では「足りない」になる */
  revoked?: string[]
  /** この作業で作る画像の見込みの枚数（needs に image があるときだけ。費用の見込みに使う） */
  images?: number
  /** この作業で作る、曲・3Dモデル・動画の見込みの数（needs に music・3d・video があるときだけ。費用の見込みに使う） */
  media?: Partial<Record<MediaNeed, number>>
  /** 0.6.9（A）：画像を、アプリのキー（中継の道具）で作らせる（自前の画像の機能も持つエージェント〈Codex〉で、計画が選んだときだけ。書かなければ自前） */
  imageTool?: 'app'
  /**
   * 0.6.13（C・ISSUES 325）：この作業で使う画像のモデル（「会社:モデル」。計画の imageChoices のどれか）。
   * マネージャーが計画に書くか、依頼の文が会社を指していれば、アプリがその会社のモデルを入れる。無ければ、今までどおり（設定の画像のモデル）
   */
  imageModel?: string
  /**
   * この作業（チャットの作業者）が作った画像（と、曲・3Dモデル・動画）を、リポジトリのどこに、どの名前で置くか（例：game/images/back.png）。
   * 後の作業がエージェントのとき、その作業用のコピーに置く。仕上げで、合わせた結果にも入れる。作った順に、1つずつ当てる
   */
  imageFiles?: string[]
  /** この作業が終わったら、止めて、人が見る（承認の画面で、人が付ける。マネージャーも提案できる） */
  checkpoint?: boolean
  /** この作業者に渡す、前の実行の成果物（作業ノートの成果物の一覧の名前。参考として渡す） */
  previous?: string[]
  /** 仕上げで、アプリが足した直す作業（conflict＝ぶつかりの直し／repair＝合わせた結果の直し）。合わせた結果のコピーから始める */
  fix?: { kind: 'conflict' | 'repair'; task?: string }
  /** 0.6.65：実行の途中で、人の話しかけから、マネージャーが足した作業（いまの作業を止めずに、計画の後ろに足す） */
  added?: true
  /**
   * 0.5.5「動かして確かめること」：Web のページ・アプリを作るエージェントの作業で、確認する席が、ブラウザで開いて、画面で確かめること
   * （例：「スペースで始まる」「スコアが右上に出る」「コンソールにエラーが無い」）。マネージャーが計画で書く
   */
  playChecks?: string[]
  /**
   * 0.6.2（E1）：内蔵ブラウザで外のサイトも使う作業（needs に browser:web）で、開くサイト（ドメイン。例：example.com）。
   * マネージャーが計画で書き、承認の画面に出す。ここに無いサイトを開こうとしたら、アプリが止めて、人に聞く
   */
  sites?: string[]
}

/** 動かして確かめることの数の上限 */
export const MAX_PLAY_CHECKS = 6
/** 確認の条件の並びの中で、動かして確かめることに付ける印 */
export const PLAY_CHECK_MARK = '【動かして確かめる】'

/** 置く場所の形（相対の場所。.. ・ .git ・ .agents を含まない。決まった文字だけ）。Rust 側でも、同じ決まりで確かめる */
export function validPlacePath(path: string): boolean {
  const parts = path.split('/')
  return (
    path.length > 0 &&
    path.length <= 200 &&
    parts.every((p) => p.length > 0 && p !== '.' && p !== '..' && /^[A-Za-z0-9_.-]+$/.test(p)) &&
    !['.git', '.agents'].includes(parts[0].toLowerCase())
  )
}

/** 作ったものの種類 → 拡張子 */
const EXT_OF: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'model/gltf-binary': 'glb',
  'model/x-fbx': 'fbx',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
}

/** 種類ごとの、決まった置き場所（計画に名前が無いとき） */
const placeDir = (mime: string): string => (mime.startsWith('audio/') ? 'assets/audio' : mime.startsWith('model/') ? 'assets/models' : mime.startsWith('video/') ? 'assets/video' : 'images')

/**
 * 拡張子を、実際の種類に合わせる（曲なら .mp3 に）。
 * 0.6.10（E1）：計画の名前が .png で、できた画像が JPEG なら、名前は .png のまま（置くときに、アプリが PNG に直す）
 */
export function placeName(planned: string, mime: string): string {
  const ext = EXT_OF[mime] ?? 'png'
  const sameKind = (e: string): boolean => e === ext || (ext === 'jpg' && (e === 'jpeg' || e === 'png'))
  const m = /\.([A-Za-z0-9]+)$/.exec(planned)
  if (m && sameKind(m[1].toLowerCase())) return planned
  return `${m ? planned.slice(0, -m[0].length) : planned}.${ext}`
}

/** その作業の画像（と、曲・3D・動画）を置く場所（計画に書いた名前。足りなければ images/・assets/audio/・assets/models/・assets/video/ の <作業の id>-<番号>） */
export function imagePlaces(task: Pick<PlanTask, 'id' | 'imageFiles'>, mimes: string[]): string[] {
  const safeId = task.id.replace(/[^A-Za-z0-9_-]/g, '') || 'task'
  return mimes.map((mime, i) => placeName(task.imageFiles?.[i] ?? `${placeDir(mime)}/${safeId}-${i + 1}.png`, mime))
}

/** 1つの作業で作る画像の枚数の上限（見込みが無いときは 1 枚とみなす） */
export const MAX_TASK_IMAGES = 8

/** 計画に書ける添付の数の上限 */
const MAX_PLAN_ATTACHMENTS = 20

/**
 * その会話で、ユーザーが付けた添付（同じ名前は、新しいほうだけ）。
 * マネージャーは、この中から、どのタスクに渡すかを計画に書く。
 */
export function userAttachments(entries: Pick<Entry, 'seatId' | 'attachments'>[]): AttachmentRef[] {
  const byName = new Map<string, AttachmentRef>()
  for (const e of entries) {
    if (e.seatId !== null) continue
    for (const a of e.attachments ?? []) {
      byName.delete(a.name)
      byName.set(a.name, a)
    }
  }
  return [...byName.values()].slice(-MAX_PLAN_ATTACHMENTS)
}

/** そのタスクに渡す添付（計画に書かれた名前のうち、実際にあるもの） */
export function taskAttachments(task: Pick<PlanTask, 'attachments'>, available: AttachmentRef[]): AttachmentRef[] {
  const names = new Set(task.attachments ?? [])
  return available.filter((a) => names.has(a.name))
}

export interface Plan {
  tasks: PlanTask[]
  /** 全体の完成の条件（3〜5個。合わせた結果で、1つずつ判定する） */
  overallCriteria?: string[]
  /** 計画を作ったときの、作業者の名刺（承認の画面で、要る機能と突き合わせる） */
  cards?: SeatCard[]
  /**
   * 0.5.6：確認する席（マネージャーと、別の会社のレビューの席か候補）の名刺。動かして確かめられるか（playCheck）を、承認の画面に出す。
   * 動かして確かめることがある計画だけ
   */
  checkers?: (SeatCard & { role: 'manager' | 'reviewer' })[]
  /** 0.6.13（C）：計画を作ったときに選べた、画像のモデル（画像を作る作業があるときだけ） */
  imageChoices?: ImageChoice[]
  /** 0.6.13（C）：依頼の文が画像の会社を指していた（missing＝その会社のキーが無く、別の会社のモデルになる。承認の画面で知らせる） */
  imageAsked?: { vendor: string; missing: boolean }
}

/** 1つの作業で作る、曲・3Dモデル・動画の数の上限 */
export const MAX_TASK_MEDIA = 4

/** 0.6.2（E1）：1つの作業に書ける、開くサイトの数の上限 */
export const MAX_TASK_SITES = 10

/** その作業で作る、曲・3Dモデル・動画の見込みの数（needs に無ければ 0） */
export const plannedMedia = (task: Pick<PlanTask, 'needs' | 'media'>, need: MediaNeed): number =>
  task.needs?.includes(need) ? Math.min(MAX_TASK_MEDIA, Math.max(1, Math.round(task.media?.[need] ?? 1))) : 0

/** その作業で作る画像の見込みの枚数（needs に image が無ければ 0） */
export const plannedImages = (task: Pick<PlanTask, 'needs' | 'images'>): number =>
  task.needs?.includes('image') ? Math.min(MAX_TASK_IMAGES, Math.max(1, Math.round(task.images ?? 1))) : 0

/** マネージャーが書く完成の条件の数（1つの作業につき）。足りない・多すぎる計画は、出し直させる */
export const MIN_CRITERIA = 3
export const MAX_CRITERIA = 5

/** 完成の条件（1行に1つの箇条書き）を、1つずつに分ける。行の頭の印（-、・、1. など）は、除く */
export function criteriaOf(doneCriteria: string): string[] {
  return doneCriteria
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*・•]|\d+[.)．]|[①-⑳])\s*/, '').trim())
    .filter(Boolean)
}

/** 条件の並びを、1行に1つの箇条書きにする（計画に入れる形） */
export const formatCriteria = (criteria: string[]): string => criteria.map((c) => `- ${c.replace(/\s+/g, ' ').trim()}`).join('\n')

export type PlanErrorCode =
  | 'not_json'
  | 'bad_shape'
  | 'no_tasks'
  | 'empty_id'
  | 'duplicate_id'
  | 'unknown_seat'
  | 'empty_field'
  | 'unknown_dependency'
  | 'cycle'
  | 'bad_criteria'
  | 'bad_overall'

export interface PlanError {
  code: PlanErrorCode
  /** 問題のあるタスクの id や席の名前 */
  detail?: string
}

/** モデルに出し直しを頼むときの説明（画面の文言は i18n 側にある） */
export function planErrorText(e: PlanError): string {
  const d = e.detail ? `：${e.detail}` : ''
  switch (e.code) {
    case 'not_json':
      return 'JSONとして読めません'
    case 'bad_shape':
      return `JSONの形が指定と違います${d}`
    case 'no_tasks':
      return 'タスクが1つもありません'
    case 'empty_id':
      return 'id が空のタスクがあります'
    case 'duplicate_id':
      return `id が重複しています${d}`
    case 'unknown_seat':
      return `作業者の一覧にない seat です${d}`
    case 'empty_field':
      return `instruction か doneCriteria が空です${d}`
    case 'unknown_dependency':
      return `dependsOn に存在しない id があります${d}`
    case 'cycle':
      return `dependsOn が循環しています${d}`
    case 'bad_criteria':
      return `doneCriteria は、${MIN_CRITERIA}〜${MAX_CRITERIA}個の箇条書き（文字列の配列）にしてください。1つずつ、成果物を見れば「満たしている／いない」を判定できる書き方にします${d}`
    case 'bad_overall':
      return `overallCriteria（全体の完成の条件）は、${MIN_CRITERIA}〜${MAX_CRITERIA}個の文字列の配列にしてください。全部の作業を合わせた結果を見て、1つずつ「満たしている／いない」を判定できる書き方にします`
  }
}

/**
 * 0.6.16：AI が書いた、開くファイル（file）の形。場所の中の相対パスだけ（「?」は候補の一覧）。無ければ undefined、形が違えば false。
 * 中にあるか・種類は、Rust が確かめる（ここでは形だけ）
 */
export function fileArg(v: unknown): string | undefined | false {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') return false
  const f = v.trim()
  if (!f) return undefined
  if (f === '?') return '?'
  // eslint-disable-next-line no-control-regex
  if (f.length > 300 || /[\u0000-\u001f:*?"<>|]/.test(f) || /^[\\/~]/.test(f)) return false
  const parts = f.split(/[\\/]+/).filter(Boolean)
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..' || /[. ]$/.test(p))) return false
  return f
}

/** 0.6.15：計画の代わりに、開く・止めるだけを頼まれた（tasks が空で、open.action があるとき）。file は 0.6.16。terminal・rewind・unrewind は 0.6.17 */
export interface PlanOpen {
  action: 'open' | 'stop' | 'folder' | 'vscode' | 'terminal' | 'rewind' | 'unrewind'
  target?: string
  file?: string
  reply: string
}

/** 計画の返事から、開く・止めるだけの頼みを読む。そうでなければ undefined（いつもの計画として読む） */
export function readPlanOpen(text: string): PlanOpen | undefined {
  let json: unknown
  try {
    json = extractJson(text)
  } catch {
    return undefined
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined
  const { tasks, open } = json as { tasks?: unknown; open?: unknown }
  if (Array.isArray(tasks) && tasks.length > 0) return undefined
  if (!open || typeof open !== 'object') return undefined
  const o = open as { action?: unknown; target?: unknown; file?: unknown; reply?: unknown }
  // 'play' は、0.6.15 の言い方（今の 'open' と同じ）
  const other = ['stop', 'folder', 'vscode', 'terminal', 'rewind', 'unrewind'] as const
  const action = o.action === 'play' || o.action === 'open' ? 'open' : other.find((a) => a === o.action)
  if (!action) return undefined
  const target = typeof o.target === 'string' && /^[A-Za-z0-9_:-]{1,120}$/.test(o.target.trim()) ? o.target.trim() : undefined
  const file = action === 'open' ? fileArg(o.file) : undefined
  const reply = typeof o.reply === 'string' ? o.reply.trim().slice(0, 500) : ''
  return { action, ...(target ? { target } : {}), ...(file ? { file } : {}), reply }
}

/** 文章やコードブロックに包まれていても、中の JSON を取り出す。 */
export function extractJson(text: string): unknown {
  const candidates: string[] = [text]
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fence) candidates.push(fence[1])
  for (const [open, close] of [
    ['{', '}'],
    ['[', ']'],
  ]) {
    const first = text.indexOf(open)
    const last = text.lastIndexOf(close)
    if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1))
  }
  for (const c of candidates) {
    try {
      return JSON.parse(c.trim())
    } catch {
      // 次の候補を試す
    }
  }
  throw new Error('not_json')
}

/** 先行タスクが先に来る順に並べる。循環があれば null。 */
export function topoOrder(plan: Plan): PlanTask[] | null {
  const byId = new Map(plan.tasks.map((t) => [t.id, t]))
  const state = new Map<string, 'visiting' | 'done'>()
  const out: PlanTask[] = []
  const visit = (t: PlanTask): boolean => {
    const s = state.get(t.id)
    if (s === 'done') return true
    if (s === 'visiting') return false
    state.set(t.id, 'visiting')
    for (const dep of t.dependsOn) {
      const d = byId.get(dep)
      if (d && !visit(d)) return false
    }
    state.set(t.id, 'done')
    out.push(t)
    return true
  }
  for (const t of plan.tasks) if (!visit(t)) return null
  return out
}

/** 計画が実行できる形か。問題がなければ null。ユーザーが編集したあとにも使う。 */
export function validatePlan(plan: Plan, workerIds: string[]): PlanError | null {
  if (plan.tasks.length === 0) return { code: 'no_tasks' }
  const seen = new Set<string>()
  for (const t of plan.tasks) {
    if (!t.id.trim()) return { code: 'empty_id' }
    if (seen.has(t.id)) return { code: 'duplicate_id', detail: t.id }
    seen.add(t.id)
  }
  for (const t of plan.tasks) {
    if (!workerIds.includes(t.seatId)) return { code: 'unknown_seat', detail: t.id }
    if (!t.instruction.trim() || !t.doneCriteria.trim()) return { code: 'empty_field', detail: t.id }
    for (const dep of t.dependsOn) {
      if (!seen.has(dep)) return { code: 'unknown_dependency', detail: `${t.id} → ${dep}` }
      if (dep === t.id) return { code: 'cycle', detail: t.id }
    }
  }
  if (!topoOrder(plan)) return { code: 'cycle' }
  return null
}

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

export type ParsePlanResult = { ok: true; plan: Plan } | { ok: false; error: PlanError }

/** マネージャーの出力（JSON）を計画として読む。seat は作業者の表示名か id で指定されている。 */
export function parsePlan(text: string, workers: Seat[], attachments: string[] = [], options: { overall?: boolean; previous?: string[] } = {}): ParsePlanResult {
  let json: unknown
  try {
    json = extractJson(text)
  } catch {
    return { ok: false, error: { code: 'not_json' } }
  }
  const rawTasks = Array.isArray(json) ? json : (json as { tasks?: unknown } | null)?.tasks
  if (!Array.isArray(rawTasks)) return { ok: false, error: { code: 'bad_shape', detail: 'tasks が配列ではありません' } }
  const tasks: PlanTask[] = []
  for (const raw of rawTasks as Record<string, unknown>[]) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: { code: 'bad_shape' } }
    const seatRef = str(raw.seat ?? raw.seatId).trim()
    const seat = workers.find((w) => w.name.trim() === seatRef) ?? workers.find((w) => w.id === seatRef)
    if (!seat) return { ok: false, error: { code: 'unknown_seat', detail: seatRef || str(raw.id) } }
    const deps = raw.dependsOn ?? raw.depends_on
    // 添付は、実際にある名前だけを残す（無い名前は、間違いとせずに捨てる）
    const wanted = Array.isArray(raw.attachments) ? [...new Set(raw.attachments.map(str).filter((name) => attachments.includes(name)))] : []
    // 完成の条件は、箇条書き（配列）。1つの文字列で来たときは、行ごとに分けて読む
    const rawCriteria = raw.doneCriteria ?? raw.done_criteria
    const criteria = Array.isArray(rawCriteria) ? rawCriteria.map((c) => str(c).replace(/\s+/g, ' ').trim()).filter(Boolean) : criteriaOf(str(rawCriteria))
    // 要る機能：決まった形に直し、重ねない
    const needs = Array.isArray(raw.needs) ? [...new Set(raw.needs.map((n) => normalizeNeed(str(n))).filter((n): n is string => !!n))].slice(0, 10) : []
    const images = typeof raw.images === 'number' && Number.isFinite(raw.images) ? Math.max(0, Math.min(MAX_TASK_IMAGES, Math.round(raw.images))) : undefined
    // 曲・3Dモデル・動画の数（needs にあるものだけ）
    const counted: Record<MediaNeed, unknown> = { music: raw.music, '3d': raw.models3d ?? raw['3d'], video: raw.videos ?? raw.video }
    const media: Partial<Record<MediaNeed, number>> = {}
    for (const need of MEDIA_NEEDS) {
      const n = counted[need]
      if (needs.includes(need) && typeof n === 'number' && Number.isFinite(n)) media[need] = Math.max(1, Math.min(MAX_TASK_MEDIA, Math.round(n)))
    }
    // 画像を置く場所：形の正しいものだけ（正しくない名前は、捨てて、決まった名前で置く）
    const imageFiles = Array.isArray(raw.imageFiles) ? raw.imageFiles.map((p) => str(p).trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(validPlacePath).slice(0, MAX_TASK_IMAGES) : []
    // 前の実行の成果物：作業ノートの一覧にある名前だけ
    const previous = Array.isArray(raw.previous) ? [...new Set(raw.previous.map(str).filter((name) => options.previous?.includes(name)))] : []
    // 動かして確かめること（1行ずつ。長すぎるもの・空は捨てる）
    const playChecks = Array.isArray(raw.playChecks)
      ? [...new Set(raw.playChecks.map((c) => str(c).replace(/\s+/g, ' ').trim()).filter((c) => c.length > 0 && c.length <= 200))].slice(0, MAX_PLAY_CHECKS)
      : []
    // 0.6.2（E1）：開くサイト（外のサイトも使う作業だけ。形の正しいものだけ）
    const sites = needs.includes('browser:web') && Array.isArray(raw.sites) ? [...new Set(raw.sites.map((s) => normalizeSite(str(s))).filter((s): s is string => !!s))].slice(0, MAX_TASK_SITES) : []
    tasks.push({
      id: str(raw.id).trim(),
      seatId: seat.id,
      instruction: str(raw.instruction),
      doneCriteria: formatCriteria(criteria),
      dependsOn: Array.isArray(deps) ? deps.map(str).filter(Boolean) : [],
      ...(wanted.length > 0 ? { attachments: wanted } : {}),
      ...(needs.length > 0 ? { needs } : {}),
      // 0.6.4（C）：エンジン（エディターの中でコードが動く）は、外しておく。人が承認の画面で、作業ごとにチェックを入れたときだけ使う
      ...(needs.some(isEngineNeed) ? { revoked: needs.filter(isEngineNeed) } : {}),
      ...(needs.includes('image') && images !== undefined ? { images: Math.max(1, images) } : {}),
      ...(needs.includes('image') && raw.imageTool === 'app' ? { imageTool: 'app' as const } : {}),
      ...(needs.includes('image') && typeof raw.imageModel === 'string' && raw.imageModel.trim() ? { imageModel: raw.imageModel.trim().slice(0, 120) } : {}),
      ...(Object.keys(media).length > 0 ? { media } : {}),
      ...(imageFiles.length > 0 ? { imageFiles } : {}),
      ...(raw.checkpoint === true ? { checkpoint: true } : {}),
      ...(previous.length > 0 ? { previous } : {}),
      ...(playChecks.length > 0 ? { playChecks } : {}),
      ...(sites.length > 0 ? { sites } : {}),
    })
  }
  const rawOverall = Array.isArray(json) ? undefined : (json as { overallCriteria?: unknown }).overallCriteria
  // 6個以上なら、先の5個だけを使う
  const overallCriteria = Array.isArray(rawOverall) ? rawOverall.map((c) => str(c).replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, MAX_CRITERIA) : []
  const plan: Plan = { tasks, ...(overallCriteria.length > 0 ? { overallCriteria } : {}) }
  const error = validatePlan(
    plan,
    workers.map((w) => w.id),
  )
  if (error) return { ok: false, error }
  // マネージャーが書いた条件は、3〜5個（人が、あとで計画を直すときは、この決まりは当てない）
  const loose = tasks.find((t) => {
    const n = criteriaOf(t.doneCriteria).length
    return n < MIN_CRITERIA || n > MAX_CRITERIA
  })
  if (loose) return { ok: false, error: { code: 'bad_criteria', detail: loose.id } }
  // 全体の条件は、書いてあれば3個以上（書いていない計画は、そのまま通す。承認の画面で、人が足せる。DECISIONS 参照）
  if (options.overall && overallCriteria.length > 0 && overallCriteria.length < MIN_CRITERIA) return { ok: false, error: { code: 'bad_overall' } }
  return { ok: true, plan }
}

/** 完成の条件1つの判定：満たしているか、その根拠（成果物の、どこで確かめたか） */
export interface CriterionVerdict {
  met: boolean
  evidence: string
  /** 確認する側が画像を見られないので、人が確かめる条件（合否には数えない。カードに出す） */
  human?: boolean
}

/** 確認する側が、画像を見られないときに、根拠の頭に書かせる印 */
export const HUMAN_CHECK_MARK = '人が確かめる'

/**
 * 画面で確かめる条件か（「ブラウザで開いたとき」「コンソールにエラーが無い」「見た目」など）。
 * ファイルを読むだけの確認では判定できないので、動かして確かめる側の条件として扱う（ISSUES 238）。
 * 動かして確かめる条件そのもの（印つき）は、ここでは数えない
 */
export function isScreenCriterion(text: string): boolean {
  if (text.startsWith(PLAY_CHECK_MARK)) return false
  return /ブラウザ|画面(で|上|に表示|を開)|コンソール|devtools|開発者ツール|目視|見た目|スクリーンショット|実際の表示|実際に表示|実描画|console/i.test(text)
}

/** 画面で確かめる条件を、確かめられなかったときに書く根拠 */
export const SCREEN_DEFERRED = `${HUMAN_CHECK_MARK}：画面で確かめる条件なので、ファイルを読むだけの確認では判定しません`

/** 合否：条件を全部満たし、止める問題が無いこと（厳しさで、止める問題が変わる） */
export function reviewPasses(criteria: CriterionVerdict[], issues: ReviewIssue[], strictness: Strictness): boolean {
  const blocking = strictness === 'lenient' ? [] : strictness === 'strict' ? issues : issues.filter((i) => i.severity === 'major')
  return criteria.every((c) => c.met) && blocking.length === 0
}

/**
 * 動かして確かめられなかった確認で、画面で確かめる条件を、人が確かめる条件に回す（合否に数えない）。
 * reason には、確かめられなかった理由を書く
 */
export function deferScreenCriteria(review: Review, criteria: string[], strictness: Strictness, reason: string): Review {
  if (!review.criteria) return review
  let changed = false
  const verdicts = review.criteria.map((v, i) => {
    if (!isScreenCriterion(criteria[i] ?? '') || v.human) return v
    changed = true
    return { met: true, human: true, evidence: `${SCREEN_DEFERRED}（${reason}）` }
  })
  if (!changed) return review
  return { ...review, criteria: verdicts, pass: reviewPasses(verdicts, review.issues ?? [], strictness) }
}

/** 元の依頼に照らした問題（抜け・誤り・質）。major＝直さないと、依頼を満たさない ／ minor＝直したほうがよい */
export interface ReviewIssue {
  severity: 'major' | 'minor'
  note: string
}

export interface Review {
  pass: boolean
  /** マネージャーのまとめ（前の形の確認結果では、判定の理由） */
  reason: string
  /** 条件ごとの判定（条件の順） */
  criteria?: CriterionVerdict[]
  issues?: ReviewIssue[]
}

export interface CrossReview {
  /** 指摘（「ファイル：内容」の形） */
  findings: string[]
  summary: string
}

/** 「別の会社のレビュー」の結果（JSON）を読む。読めなければ null。 */
export function parseCrossReview(text: string): CrossReview | null {
  try {
    const json = extractJson(text) as { findings?: unknown; summary?: unknown }
    if (!Array.isArray(json?.findings)) return null
    const findings = (json.findings as unknown[])
      .map((f) => {
        if (typeof f === 'string') return f.trim()
        const item = (f && typeof f === 'object' ? f : {}) as { file?: unknown; note?: unknown }
        const note = str(item.note).trim()
        const file = str(item.file).trim()
        return note ? (file ? `${file}：${note}` : note) : ''
      })
      .filter(Boolean)
    return { findings, summary: str(json.summary).trim() }
  } catch {
    return null
  }
}

/**
 * マネージャーの確認結果（JSON）を読む。読めなければ null（合格とはみなさない）。
 * 合否は、マネージャーの言い分ではなく、ここで決める：
 * - 完成の条件を、1つずつ見る。1つでも満たしていなければ、不合格
 * - 判定が無い条件、根拠の無い「満たしている」は、満たしていない扱い（確かめられないものは、満たしていない）
 * - 元の依頼に照らした問題：ふつうは、重大なものがあれば不合格。厳しめは、小さなものがあっても不合格。甘めは、条件だけで決める
 */
export function parseReview(text: string, criteriaCount = 0, strictness: Strictness = 'normal', humanAllowed = false): Review | null {
  let json: unknown
  try {
    json = extractJson(text)
  } catch {
    return null
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null
  const raw = json as { criteria?: unknown; issues?: unknown; summary?: unknown; pass?: unknown; reason?: unknown }
  if (Array.isArray(raw.criteria)) {
    const byIndex = new Map<number, CriterionVerdict>()
    raw.criteria.forEach((item, position) => {
      const o = (item && typeof item === 'object' ? item : {}) as { index?: unknown; met?: unknown; evidence?: unknown }
      const index = typeof o.index === 'number' && Number.isInteger(o.index) && o.index >= 1 ? o.index : position + 1
      const evidence = str(o.evidence).trim()
      // 画像を見られない確認では、画像の中身でしか確かめられない条件を、人に回す（それだけで不合格にしない）
      const human = humanAllowed && evidence.startsWith(HUMAN_CHECK_MARK)
      if (!byIndex.has(index)) byIndex.set(index, human ? { met: true, evidence, human: true } : { met: o.met === true && evidence.length > 0, evidence })
    })
    const criteria = Array.from({ length: criteriaCount }, (_, i) => byIndex.get(i + 1) ?? { met: false, evidence: '' })
    const issues: ReviewIssue[] = (Array.isArray(raw.issues) ? raw.issues : [])
      .map((item): ReviewIssue => {
        if (typeof item === 'string') return { severity: 'major', note: item.trim() }
        const o = (item && typeof item === 'object' ? item : {}) as { severity?: unknown; note?: unknown }
        // 重さが分からない問題は、重大として扱う（甘く見ない）
        return { severity: o.severity === 'minor' ? 'minor' : 'major', note: str(o.note).trim() }
      })
      .filter((i) => i.note)
    return { pass: reviewPasses(criteria, issues, strictness), reason: str(raw.summary).trim(), criteria, issues }
  }
  // 前の形（合否だけ）：不合格は、そのまま受け取る。合格は、条件ごとの判定が無いので、認めない（出し直させる）
  if (raw.pass === false) return { pass: false, reason: str(raw.reason) }
  return null
}

/** 不合格の理由を、作業者に返す文にする：満たしていない条件（と、その根拠）、依頼に照らした問題 */
export function rejectionText(criteria: string[], review: Review): string {
  const lines: string[] = []
  const unmet = (review.criteria ?? []).map((v, i) => ({ v, i })).filter(({ v }) => !v.met)
  if (unmet.length > 0) {
    lines.push('満たしていない条件：')
    for (const { v, i } of unmet) lines.push(`- 条件${i + 1}「${criteria[i] ?? ''}」：${v.evidence || '成果物から、確かめられませんでした'}`)
  }
  const issues = review.issues ?? []
  if (issues.length > 0) {
    lines.push('元の依頼に照らした問題：')
    for (const issue of issues) lines.push(`- （${issue.severity === 'major' ? '重大' : '軽い'}）${issue.note}`)
  }
  if (review.reason.trim()) lines.push(lines.length > 0 ? `まとめ：${review.reason.trim()}` : review.reason.trim())
  return lines.join('\n')
}
