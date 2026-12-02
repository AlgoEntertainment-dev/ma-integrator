import { issueNumberOf } from './issues'
import {
  agentBranch,
  isAgentSeat,
  isRunActive,
  isRunOpen,
  managerSetup,
  topoOrder,
  validatePlan,
  validateRun,
  type TaskState,
  type AttachmentRef,
  type Entry,
  type ModelInfo,
  type Plan,
  type PlanError,
  type Seat,
  type LargeFile,
} from '../engine'
import { NO_ADVICE, seatAdvice, type Catalog, type CatalogContext, type SeatAdvice } from '../catalog'
import { t } from '../i18n'
import { PROVIDER_META, providerMeta } from '../providers'
import { explainError, type ErrorCode } from './errors'
import { orderModels } from './modelOrder'
import { matchOpenRouterModel } from './priceMap'
import { favoriteKey, type Conversation, type KeyReadiness, type ModelNews, type ModelsState, type NewModel, type RunRecord } from './types'

// 状態から計算で出せるもの。コアも画面も、同じ関数を使う（別のフラグを持たない）。

export const isBusy = (conv: Conversation): boolean => conv.runs.some((r) => isRunActive(r.status))
export const openRun = (conv: Conversation): RunRecord | undefined => conv.runs.find((r) => isRunOpen(r.status))

/**
 * 送信できない理由（画面に出す文言）。送信できるなら null。
 * models を渡すと、エージェントの席について、そのエージェントが登録してあるかも確かめる。
 */
export function sendBlocker(conv: Conversation, keys: KeyReadiness, models?: Record<string, ModelsState>): string | null {
  const open = openRun(conv)
  if (open?.status === 'awaiting_approval') return t.blockers.awaiting
  if (open?.status === 'awaiting_decision') return t.blockers.awaitingDecision
  if (open?.status === 'interrupted') return t.blockers.interrupted
  if (open) return t.blockers.busy
  const blocker = validateRun(conv.mode, conv.seats)
  if (blocker) return t.blockers[blocker]
  for (const seat of conv.seats) {
    const meta = providerMeta(seat.providerId)
    if (!meta) return t.blockers.unknown_provider
    if (!meta.needsKey) continue
    if (keys.locked) return t.blockers.keys_locked
    if (!keys.ready[seat.providerId]) return t.blockers.missing_key(meta.label)
  }
  return agentSeatBlocker(conv, conv.seats.filter(isAgentSeat), models)
}

/** エージェントの席を動かせない理由（作業場所・登録・同意）。動かせるなら null */
export function agentSeatBlocker(conv: Conversation, agents: Seat[], models?: Record<string, ModelsState>): string | null {
  // エージェントの席：作業場所（git のリポジトリ）と、エージェントの登録が要る
  if (agents.length > 0) {
    if (!conv.workspace) return t.blockers.agent_needs_workspace
    if (!conv.workspace.git) return t.blockers.agent_needs_git
    const registered = models?.agent
    if (registered?.status === 'ready') {
      for (const seat of agents) {
        const info = registered.list.find((m) => m.id === seat.modelId)
        if (!info) return t.blockers.agent_not_registered
        // 隔離できないエージェントは、この作業場所で動かすことに、同意が要る
        if (info.agentIsolated === false && !runsInWsl(conv, seat.modelId) && !conv.workspace.consent?.includes(seat.modelId)) return t.blockers.agent_needs_consent(info.name)
      }
    }
  }
  return null
}

// ---- エージェントの成果の扱い ----

/** 取り込める作業：エージェントが担当して、確認まで終わった（完了の）タスク。先行タスクが先に来る順 */
export function integrableTasks(run: RunRecord): TaskState[] {
  if (!run.plan || !run.board) return []
  const board = run.board
  return (topoOrder(run.plan) ?? run.plan.tasks)
    .map((task) => board.find((s) => s.taskId === task.id))
    .filter((s): s is TaskState => !!s && s.status === 'done' && !!s.agent?.branch)
}

/** 0.6.4（A）：その実行の作業で、大きいので git に入れなかったファイル（同じ場所は1つに） */
export function runLargeFiles(run: RunRecord): LargeFile[] {
  const seen = new Map<string, LargeFile>()
  for (const s of run.board ?? []) for (const f of s.agent?.large ?? []) seen.set(f.path, f)
  return [...seen.values()]
}

/** 作業者の設定・指示として読まれるフォルダと、ファイル（Rust の project_config.rs と同じ） */
const AGENT_CONFIG_DIRS = ['.claude', '.codex', '.gemini', '.cursor', '.agents', '.agent', '.opencode', '.muse', '.grok', '.antigravity', '.deepseek', '.dsh', '.vscode']
const AGENT_CONFIG_FILES = ['.mcp.json', 'claude.md', 'claude.local.md', 'agents.md', 'agents.override.md', 'gemini.md', 'opencode.json', 'opencode.jsonc', '.cursorrules', '.geminiignore', '.cursorignore']

/** 作業者の設定・指示のファイルか（0.6.0。書き換えたら、差分と取り込みの画面で、目立たせる） */
export function isAgentConfigPath(path: string): boolean {
  const parts = path.replace(/\\/g, '/').toLowerCase().split('/').filter((p) => p && p !== '.')
  const name = parts.pop()
  if (!name) return false
  return AGENT_CONFIG_FILES.includes(name) || parts.some((d) => AGENT_CONFIG_DIRS.includes(d))
}

/** その実行で、作業者が書き換えた設定のファイル（作業の差分のファイルから） */
export const changedAgentConfig = (states: Pick<TaskState, 'agent'>[]): string[] => [...new Set(states.flatMap((s) => (s.agent?.files ?? []).filter(isAgentConfigPath)))]

/** その実行で、エージェントが作ったブランチ（作業を始めたタスクのぶん） */
export const agentBranches = (run: RunRecord): string[] => (run.board ?? []).filter((s) => s.agent).map((s) => agentBranch(run.id, s.agent!.key))

/** 席のモデルの情報に、料金の出どころを添えたもの */
export interface SeatModelInfo extends ModelInfo {
  /** 単価を借りてきた OpenRouter のモデルID（各社のキーを直接登録した席だけ） */
  priceFrom?: string
}

/**
 * 席のモデルの情報（単価・出力上限・コンテキスト長）。
 * 各社のキーを直接登録した席は、単価だけを OpenRouter の一覧の対応するモデルから借りる。
 * 対応が取れなければ、単価は無し（料金は不明）のまま。
 */
export function modelInfoFor(seat: Seat, models: Record<string, ModelsState>): SeatModelInfo | undefined {
  const own = models[seat.providerId]?.list.find((m) => m.id === seat.modelId)
  if (!providerMeta(seat.providerId)?.pricedViaOpenRouter) return own
  const priced = matchOpenRouterModel(seat.providerId, seat.modelId, models.openrouter?.list ?? [])
  if (!priced) return own
  return {
    ...(own ?? { id: seat.modelId, name: seat.modelId }),
    promptPrice: priced.promptPrice,
    completionPrice: priced.completionPrice,
    ...(priced.cacheReadPrice !== undefined ? { cacheReadPrice: priced.cacheReadPrice } : {}),
    ...(priced.cacheWritePrice !== undefined ? { cacheWritePrice: priced.cacheWritePrice } : {}),
    ...(priced.reasoning ? { reasoning: true } : {}),
    priceFrom: priced.id,
  }
}

/** その接続先が、いま使えるか（キーが要らないか、キーが登録済みで本人確認も済んでいるか） */
export function providerUsable(providerId: string, keys: KeyReadiness): boolean {
  const meta = providerMeta(providerId)
  if (!meta) return false
  return !meta.needsKey || (!keys.locked && !!keys.ready[providerId])
}

/**
 * 各社に直接つないだモデルと同じモデルの、OpenRouter でのID。OpenRouter のキーが使えるときだけ返す。
 * 対応は、まずカタログ（同じ版の、接続先ごとのID）で調べ、無ければ、料金の推定と同じ名前の対応付けを使う。
 */
export function openRouterEquivalent(
  providerId: string | undefined,
  modelId: string | undefined,
  state: { catalog: Catalog; models: Record<string, ModelsState>; keys: KeyReadiness },
): string | undefined {
  if (!providerId || !modelId || providerId === 'openrouter' || !providerMeta(providerId)?.openRouterPrefix) return undefined
  if (!providerUsable('openrouter', state.keys)) return undefined
  const openRouter = state.models.openrouter
  const listed = (id: string): boolean => openRouter?.status !== 'ready' || openRouter.list.some((m) => m.id === id)
  // 0.5.4：カタログの系列は持たないので、名前で同じモデルを探す
  const found = matchOpenRouterModel(providerId, modelId, openRouter?.list ?? [])?.id
  return found && listed(found) ? found : undefined
}

/** その席で Web 検索を使えるか。使えないときは、理由（接続先が対応していない／モデルが対応していない） */
export type SearchSupport = { ok: true } | { ok: false; reason: 'provider' | 'model' }

export function searchSupport(seat: Pick<Seat, 'providerId' | 'modelId'>, models: Record<string, ModelsState>): SearchSupport {
  const search = providerMeta(seat.providerId)?.webSearch
  if (!search) return { ok: false, reason: 'provider' }
  if (search.models && !search.models.includes(seat.modelId)) return { ok: false, reason: 'model' }
  const info = models[seat.providerId]?.list.find((m) => m.id === seat.modelId)
  if (info?.supportsWebSearch === false) return { ok: false, reason: 'model' }
  return { ok: true }
}

/** 「OpenRouter 経由で試す」を出すエラーの分類：要求の形が合わない・そのモデルが見つからない・分類できない */
const FALLBACK_CODES: ErrorCode[] = ['bad_request', 'model_not_found', 'unknown']

/**
 * 各社に直接つないだ呼び出しが、パラメータの不一致などで失敗したとき、同じモデルを OpenRouter 経由で試せるなら、
 * その OpenRouter のモデルIDを返す（OpenRouter のキーが登録済みのときだけ）。自動では切り替えず、ボタンを出すのに使う。
 * 同じモデルの対応は、まずカタログ（同じ版の、接続先ごとのID）で調べ、無ければ、料金の推定と同じ名前の対応付けを使う。
 */
export function openRouterFallback(
  failed: { providerId?: string; modelId?: string; error?: string },
  state: { catalog: Catalog; models: Record<string, ModelsState>; keys: KeyReadiness },
): string | undefined {
  if (!FALLBACK_CODES.includes(explainError(failed.error, failed.providerId).code)) return undefined
  return openRouterEquivalent(failed.providerId, failed.modelId, state)
}

// ---- 添付 ----

/** その席に、その添付を送れない理由。送れるなら null */
export type AttachmentProblem = 'provider' | 'type' | 'model'

/**
 * その席に、その添付を送れるか。
 * - テキストのファイルは、本文に貼り付けて送るので、どの席にも送れる
 * - 画像と PDF は、接続先が受け取れる種類で、モデルが「受け取れない」と分かっていないときに送れる
 * - OpenRouter の PDF は、モデルが受け取れると分かっているときだけ（分からないまま送ると、別料金の読み取りに回ることがある）
 */
export function attachmentProblem(seat: Pick<Seat, 'providerId' | 'modelId'>, ref: Pick<AttachmentRef, 'kind' | 'mime'>, models: Record<string, ModelsState>): AttachmentProblem | null {
  if (ref.kind === 'text') return null
  const accepted = providerMeta(seat.providerId)?.attachments
  if (!accepted) return 'provider'
  const info = models[seat.providerId]?.list.find((m) => m.id === seat.modelId)
  if (ref.kind === 'pdf') {
    if (!accepted.pdf) return 'provider'
    if (info?.supportsPdf === false || (seat.providerId === 'openrouter' && info?.supportsPdf !== true)) return 'model'
    return null
  }
  if (!accepted.image.includes(ref.mime)) return accepted.image.length === 0 ? 'provider' : 'type'
  return info?.supportsImages === false ? 'model' : null
}

/**
 * そのエージェントを、この作業場所では、WSL2 の中（Linux の囲いの中）で動かすか。
 * WSL の中で動かせるのは Claude Code だけ。そろっていないものがあれば、Rust 側が、囲いなしでは動かさずに断る
 */
export const runsInWsl = (conv: Pick<Conversation, 'workspace'>, kind: string): boolean => kind === 'claude' && !!conv.workspace?.wsl

/** その実行が「効果を測る」の一部なら、始めたときのコミット */
export const compareBase = (conv: Conversation | undefined, runId: string): string | undefined =>
  conv?.comparisons?.find((c) => c.a === runId || c.b === runId)?.base

/** これから送る添付のうち、送れない席があるもの（最初の1件）。全部送れるなら null */
export function attachmentBlocker(
  conv: Conversation,
  refs: AttachmentRef[],
  models: Record<string, ModelsState>,
): { seat: Seat; ref: AttachmentRef; problem: AttachmentProblem } | null {
  for (const ref of refs) {
    for (const seat of conv.seats) {
      const problem = attachmentProblem(seat, ref, models)
      if (problem) return { seat, ref, problem }
    }
  }
  return null
}

// ---- 「まとめる」と、返事1つのやり直し ----

/** 最後のやり取り：ユーザーの発言から始まった最後の実行と、その続き（まとめる・やり直し）の実行 */
function lastTurn(conv: Conversation): { base: RunRecord; entries: Entry[] } | undefined {
  let start = conv.runs.length - 1
  while (start >= 0 && conv.runs[start].origin) start--
  if (start < 0) return undefined
  const ids = new Set(conv.runs.slice(start).map((r) => r.id))
  return { base: conv.runs[start], entries: conv.entries.filter((e) => ids.has(e.runId)) }
}

const live = (e: Entry): boolean => e.seatId !== null && !e.superseded && !e.rewound

/**
 * 「まとめる」を頼める席。頼めないときは undefined。
 * 頼めるのは、最後のやり取りが並列で、2つ以上の席の回答が出そろっていて、まだまとめが無いとき。
 * まとめ役の席が決めてあればその席、無ければ最初の席が書く。
 */
export function summarizeSeat(conv: Conversation): Seat | undefined {
  const turn = lastTurn(conv)
  if (!turn || openRun(conv) || turn.base.mode !== 'parallel') return undefined
  const replies = turn.entries.filter((e) => live(e) && e.kind === 'message' && e.status === 'done')
  if (new Set(replies.map((e) => e.seatId)).size < 2) return undefined
  if (turn.entries.some((e) => live(e) && e.kind === 'summary' && e.status !== 'error' && e.status !== 'aborted')) return undefined
  return conv.seats.find((s) => s.id === conv.mode.summarizerSeatId) ?? conv.seats[0]
}

/**
 * その返事だけをやり直せるか。やり直せるのは、後ろの発言に影響しない場面だけ：
 * - 最後のやり取りの返事で、実行が終わっている
 * - 1対1か並列の回答（まとめがまだ無いとき）、または、そのやり取りの最後の返事
 * マネージャー型の計画・成果物・確認・最終報告は、対象にしない。
 */
export function canRedo(conv: Conversation, entry: Entry): boolean {
  const turn = lastTurn(conv)
  if (!turn || openRun(conv) || !live(entry) || entry.status === 'streaming') return false
  if (entry.kind !== 'message' && entry.kind !== 'summary') return false
  if (turn.base.mode === 'manager' || !turn.entries.some((e) => e.id === entry.id)) return false
  if (!conv.seats.some((s) => s.id === entry.seatId)) return false
  const replies = turn.entries.filter(live)
  if (replies[replies.length - 1]?.id === entry.id) return true
  const independent = turn.base.mode === 'single' || turn.base.mode === 'parallel'
  return independent && entry.kind === 'message' && !replies.some((e) => e.kind === 'summary')
}

// ---- 会話の検索 ----

export interface ConversationHit {
  conversation: Conversation
  /** 中身で見つかったときの、その前後の文章（題名だけで見つかったときは undefined） */
  snippet?: string
}

/**
 * 会話を、題名と中身から探す。空白で区切った言葉を、すべて含む会話だけを返す（大文字と小文字は区別しない）。
 * 並びは、もとの並び（新しい順）のまま。
 */
/** 0.6.42：GitHub の Issue から始めた会話なら、その Issue の番号（最初の依頼から） */
export function convIssue(conv: Conversation): number | undefined {
  const first = conv.entries.find((e) => e.seatId === null)
  return first ? issueNumberOf(first.content) : undefined
}

export function searchConversations(conversations: Conversation[], query: string): ConversationHit[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return conversations.map((conversation) => ({ conversation }))
  const hits: ConversationHit[] = []
  for (const conversation of conversations) {
    const title = conversation.title.toLowerCase()
    const bodies = conversation.entries.map((e) => e.content)
    const all = [title, ...bodies.map((b) => b.toLowerCase())].join('\n')
    if (!terms.every((term) => all.includes(term))) continue
    // 題名に無い言葉が最初に出てくるところを、抜き出して見せる
    const missing = terms.find((term) => !title.includes(term))
    let snippet: string | undefined
    if (missing) {
      const body = bodies.find((b) => b.toLowerCase().includes(missing)) ?? ''
      const at = body.toLowerCase().indexOf(missing)
      const from = Math.max(0, at - 20)
      snippet = `${from > 0 ? '…' : ''}${body.slice(from, at + missing.length + 40).replace(/\s+/g, ' ')}${at + missing.length + 40 < body.length ? '…' : ''}`
    }
    hits.push({ conversation, snippet })
  }
  return hits
}

/** カタログに渡す、いまの状況（取得済みのモデル一覧と、使える接続先） */
export function catalogContext(models: Record<string, ModelsState>, keys: KeyReadiness): CatalogContext {
  return {
    models: Object.fromEntries(Object.entries(models).map(([id, m]) => [id, m.status === 'ready' ? m.list : undefined])),
    usable: (providerId) => providerUsable(providerId, keys),
    providerOrder: PROVIDER_META.map((p) => p.id),
  }
}

/** 席のモデルについてのお知らせ（新しい版・一覧から消えた・提供終了が近い） */
export function adviceFor(seat: Seat, models: Record<string, ModelsState>, now?: number): SeatAdvice {
  const state = models[seat.providerId]
  if (state?.status !== 'ready') return NO_ADVICE
  return seatAdvice(seat, state.list, now)
}

/** モデル選びの一覧の1行 */
export interface ModelRow {
  model: ModelInfo
  favorite: boolean
  isNew: boolean
}

/**
 * モデル選びの一覧に出す、その接続先のモデル。料金を付けて、並べたもの。
 * - 各社に直接つなぐ接続先は、料金が一覧に入っていないので、OpenRouter の一覧の対応するモデルから借りる（席の料金の推定と同じ）
 * - 並べ方は、「系列の中で何番目に新しいか → 賢い系列が先」（modelOrder.ts）
 */
export function modelsForPicker(providerId: string, models: Record<string, ModelsState>): ModelInfo[] {
  const list = models[providerId]?.list ?? []
  const borrow = providerMeta(providerId)?.pricedViaOpenRouter ? (models.openrouter?.list ?? []) : []
  const priced = list.map((model) => {
    if (borrow.length === 0 || (model.promptPrice !== undefined && model.completionPrice !== undefined)) return model
    const from = matchOpenRouterModel(providerId, model.id, borrow)
    return from ? { ...model, promptPrice: from.promptPrice, completionPrice: from.completionPrice } : model
  })
  return orderModels(priced)
}

/**
 * モデル一覧を、検索の言葉で絞り込む。空白で区切った言葉を、すべて含むものだけを残す。
 * 並び順は、お気に入りが先。そのほかは、渡された順のまま（modelsForPicker が並べた順）。新着には、目印だけを付ける。
 */
export function filterModels(
  list: ModelInfo[],
  query: string,
  favorites: string[],
  newItems: NewModel[],
  providerId: string,
  limit: number,
): { rows: ModelRow[]; total: number } {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const fav = new Set(favorites)
  const fresh = new Set(newItems.filter((n) => n.providerId === providerId).map((n) => n.modelId))
  const rows = list
    .filter((m) => {
      const text = `${m.id} ${m.name}`.toLowerCase()
      return terms.every((term) => text.includes(term))
    })
    .map((model) => ({ model, favorite: fav.has(favoriteKey(providerId, model.id)), isNew: fresh.has(model.id) }))
    // 並べ替えは、順番を保つ（同じ組の中は、渡された順のまま）
    .sort((a, b) => Number(b.favorite) - Number(a.favorite))
  return { rows: rows.slice(0, limit), total: rows.length }
}

/** お知らせに出す新着（お知らせを閉じたあとに現れたものだけ） */
export const unseenNews = (news: ModelNews): NewModel[] => news.items.filter((n) => n.seenAt > news.dismissedAt)

/** 0.6.2（A）：新着の1行。同じモデルが、接続先違い（OpenRouter 経由・直接・まとめ払い）で並ぶときは、1行にまとめる */
export interface NewsGroup {
  key: string
  name: string
  /** 接続先（並んだ順）。batch は、まとめ払いの版 */
  via: { providerId: string; batch: boolean }[]
  seenAt: number
}

/** モデルの ID から、会社の頭（`google/`）と、まとめ払いの印（`:batch`）を外したもの */
const newsKey = (modelId: string): string => modelId.replace(/:batch$/i, '').replace(/^[^/]+\//, '').toLowerCase()
const isBatch = (n: NewModel): boolean => /:batch$/i.test(n.modelId) || /\(batch\)\s*$/i.test(n.name)
/** 表示の名前：「Google: 」などの会社の頭と、「(batch)」を外す */
const newsName = (name: string): string => name.replace(/\s*\(batch\)\s*$/i, '').replace(/^[^:：]{1,40}[:：]\s*/, '').trim() || name

export function groupNews(items: NewModel[]): NewsGroup[] {
  const groups = new Map<string, NewsGroup>()
  for (const n of items) {
    const key = newsKey(n.modelId)
    const g = groups.get(key)
    const via = { providerId: n.providerId, batch: isBatch(n) }
    if (!g) {
      groups.set(key, { key, name: newsName(n.name), via: [via], seenAt: n.seenAt })
      continue
    }
    if (!g.via.some((v) => v.providerId === via.providerId && v.batch === via.batch)) g.via.push(via)
    g.seenAt = Math.max(g.seenAt, n.seenAt)
  }
  // 接続先は、直接 → OpenRouter → まとめ払い の順
  const rank = (v: { providerId: string; batch: boolean }): number => (v.batch ? 2 : v.providerId === 'openrouter' ? 1 : 0)
  return [...groups.values()].map((g) => ({ ...g, via: [...g.via].sort((a, b) => rank(a) - rank(b)) })).sort((a, b) => b.seenAt - a.seenAt)
}

/** 編集後の計画が実行できる形かを調べる。 */
export function planProblem(conv: Conversation, plan: Plan): PlanError | null {
  const setup = managerSetup(conv.mode, conv.seats)
  return validatePlan(plan, setup ? setup.workers.map((w) => w.id) : [])
}

/**
 * 再起動で途切れた実行を、そろえる（通信も、エージェントのプロセスも、もう続いていないため）。
 * - エージェントが作業していた実行は「中断」にして、止まっていた作業ごとに、続きから・ブランチのまま残す・捨てるを選んでもらう
 * - それ以外の実行は「停止」にする
 * - 取り込みの途中で止まったものは、取り込む前に戻す
 */
export function closeInterrupted(conv: Conversation): Conversation {
  const stuck = (r: RunRecord): boolean => isRunActive(r.status) || r.integration?.status === 'merging' || r.integration?.status === 'reverting'
  if (!conv.runs.some(stuck) && !conv.entries.some((e) => e.status === 'streaming')) {
    if (!conv.approvals?.length) return conv
    // 承認待ちだけが残っている（待っていた実行は、もう無い）
    const { approvals: _gone, ...rest } = conv
    return rest
  }
  // 0.6.13：取り消しの途中で止まったものは、取り込んだ形に戻す（取り消すかは、もう一度、人が決める）
  const settle = (r: RunRecord): RunRecord =>
    r.integration?.status === 'merging' ? { ...r, integration: { status: 'pending' } } : r.integration?.status === 'reverting' ? { ...r, integration: { ...r.integration, status: 'merged' } } : r
  return {
    ...conv,
    runs: conv.runs.map((run) => {
      const r = settle(run)
      if (!isRunActive(r.status)) return r
      const idle = (s: TaskState): TaskState => ({ ...s, activity: undefined, touched: undefined, secretsAsk: undefined })
      if (r.plan && r.board?.some((s) => s.agent)) {
        return {
          ...r,
          status: 'interrupted',
          board: r.board.map((s) => {
            if (s.status === 'working' || s.status === 'reviewing' || (s.status === 'rejected' && s.agent)) {
              // エージェントの作業は、作業用のコピーに途中までの変更が残っているので、扱いを選んでもらう。API の作業者の作業は、最初からやり直す
              return s.agent ? { ...idle(s), status: 'interrupted', recovery: undefined } : { ...s, status: 'waiting' }
            }
            return idle(s)
          }),
        }
      }
      // 「終わったら止めて見る」作業が、人を待っていた：判断待ちとして残す（判断すると、続きから動く）。途中だった API の作業は、最初からやり直す
      if (r.plan && r.board?.some((s) => s.checkpoint === 'waiting')) {
        return {
          ...r,
          status: 'awaiting_decision',
          board: r.board.map((s) => (s.status === 'working' || s.status === 'reviewing' || s.status === 'rejected' ? { ...idle(s), status: 'waiting' } : idle(s))),
        }
      }
      return {
        ...r,
        status: 'stopped',
        board: r.board?.map((s) => (s.status === 'done' || s.status === 'aborted' ? s : { ...idle(s), status: 'aborted', abortReason: 'stopped' })),
      }
    }),
    // 生成の途中だった発言は「中断」に。動かしていた・承認を待っていた道具は「失敗」に
    entries: conv.entries.map((e) =>
      e.status === 'streaming'
        ? { ...e, status: 'aborted', ...(e.tools ? { tools: e.tools.map((r) => (r.status === 'running' || r.status === 'awaiting' ? { ...r, status: 'error' as const } : r)) } : {}) }
        : e,
    ),
    approvals: undefined,
  }
}

/** 中断した実行（続きから・残す・捨てるの判断を待っている実行）がある会話 */
export const interruptedConversations = (conversations: Conversation[]): Conversation[] =>
  conversations.filter((c) => c.runs.some((r) => r.status === 'interrupted'))
