import { imageChoices, relayGen } from './relayGen'
import { autoIntegrable, autoIntegrateCheck, autoIntegrateOn, integrateStop } from './autoIntegrate'
import { smallPlan } from './autoApprove'
import { budgetOf, effectiveLimit, LIMIT_KEYS, LIMIT_RANGES, limitOrUnlimited, newWatches } from './limits'
import {
  toolImageMode,
  type AppGen,
  WORKER_AGENT_KINDS,
  AGENT_ACCESS_CAUTION,
  AGENT_LABEL,
  AGENT_MCP_RELAY,
  AGENT_MODEL_CHOICES,
  agentBilling,
  modelChoicesOf,
  type CliStatus,
  AGENT_PROVIDER_ID,
  CLI_PROVIDER_ID,
  CLI_SEAT_KINDS,
  cliKindOf,
  cliModelOf,
  createCliSeatProvider,
  isManualCliSeat,
  OPT_IN_CLI_NOTE,
  applyModeChange,
  buildSteps,
  canTransitionIntegration,
  countCrossReviews,
  isAgentSeat,
  managerSetup,
  isRunOpen,
  UNLIMITED,
  MAX_SEARCHES_PER_CALL,
  vendorOfSeat,
  type IntegrationStatus,
  compareStep,
  canTransitionRun,
  countCalls,
  countManagerCalls,
  decideUnverified,
  DEFAULT_MODE,
  executePlan,
  hasPendingRecovery,
  hasUnverified,
  initialBoard,
  prompts,
  isRunAwaiting,
  recoverTask,
  type RecoveryChoice,
  planWithManager,
  redoStep,
  resolveMode,
  RunContext,
  runSteps,
  sumTotals,
  transitionRun,
  type AttachmentRef,
  type Entry,
  type Plan,
  type Provider,
  type RunContextOptions,
  TOOL_DENIED_NOTE,
  TOOL_UNKNOWN_NOTE,
  claimCheckCue,
  claimCheckText,
  type ToolHost,
  type RunStatus,
  type Seat,
  type ModelInfo,
  type Step,
  type SendBackBlock,
  type TaskState,
  type AgentKind,
  type TaskAgentInfo,
  type UnverifiedDecision,
  agentKindOf,
  agentModelOf,
  agentVendor,
  VENDOR_NAME,
  type SeatToolInfo,
  type TaskImage,
  type TaskImageRequest,
  applyCheckpoint,
  humanRejectReason,
  hasCheckpoint,
  humanEdit,
  INTEGRATION_KEY,
  noteLength,
  noteText,
  NOTE_LIMIT,
  normalizeNote,
  emptyNote,
  humanLines,
  noteDelta,
  revertRunNote,
  type CheckpointDecision,
  type CheckpointInbox,
  type NoteSection,
  type PlaceFile,
  type FileExcerpt,
  imagePlaces,
  SEAT_SHOT_SIDE,
  missingFromReport,
  type UnfinishedTask,
} from '../engine'
import { GEN_KINDS, genPrice, imageModelsOf, imagePrice } from '../catalog'
import { autoOutputLimit, reviewerChoices, searchBilledPerPrompt, searchPriceOf, withBuiltins, withCachePrices, type Catalog } from '../catalog'
import { t } from '../i18n'
import { carryAfterRemoval, normalizeTeam, teamCap, teamSpend } from './team'
import { PROVIDER_META, providerMeta, setCustomProviders } from '../providers'
import { isCustomProviderId } from '../providers/custom'
import { seatDestination } from '../providers/destinations'
import { MODE_CHOICES, addParts, arrangeFor, canRemoveSeat, defaultTemplate, templateStock, type ModeChoice } from './modeChoice'
import { forScreens, mcpToolName, mcpToolSource, type McpServerView } from './mcp'
import { memoryToolSource, scopesFor, workspaceScopeOf } from './memory'
import { docsToolSource, saveDeliverable, type ChangeDocs } from './docs'
import { currentImageModel, imageToolSource } from './images'
import { currentGenModel, GEN_GROUP, genToolSource } from './generators'
import { forStorage } from './grounding'
import { repairConversation } from './repair'
import { QUEUE_DELAY_MS, QUEUE_MAX, queueReady, steerWay } from './queue'
import { runControl, type ControlPorts } from './control'
import { canSendBack, doneAgentTasks, fromView, playActive, playChangeNote, playKeys, playUnmet, settlePlays, type PlayOpen, type PlayPlatform, type PlayState } from './play'
import {
  activePlays,
  choiceLabel,
  choicesText,
  fileArg,
  fileChoicesText,
  fileOutcome,
  isOpenAction,
  isWebFile,
  OPEN_TOOLS_NOTE,
  openActionOf,
  openToolSpecs,
  pickChoice,
  playOutcome,
  STOP_ALL,
  workspaceBaseRun,
  type OpenAction,
  type OpenChoice,
  type OpenNote,
  type OpenOutcome,
  type OpenProbe,
} from './openByChat'
import { chatRewindTarget, latestRewind, newRewind, rewindRange, undoBlock } from './rewind'
import { alreadyNoted, checkClaims, claimsOf, mismatchNote } from './claimCheck'
import { createDoc, restoreDoc, updateDoc, type Doc } from '../docs/docs'
import { GLOBAL_SCOPE, addMemory, formatMemory, looksSecret, memoryNote, parseMemory, selectMemories, tidy, today, type AddOutcome, type MemoryItem, type MemoryScope } from '../memory/memory'
import { makeApproval, mcpGroup, needsApproval, seatToolGroups, toolKey, uniqueTools, type AppTool, type ToolSource } from './tools'
import type { CorePlatform, OwnMcp, RereadOutcome, RewindItem } from './platform'
import { serverEngine } from '../engine/team'
import { cleanComment, MAX_COMMENTS, sendComments } from '../engine/diffComments'
import { parseTalk, talkMessages, TALK_SCHEMA } from '../engine/managerTalk'
import type { Delivery } from '../engine/types'
import { CREATE_TOOL, fixRequest, githubServer, parseComments, parseCreated, parseState, parseStatus, prKeys, prText, READ_TOOL, AUTO_FIX_MAX } from './pullRequest'
import { issueServer, LIST_PAGE_SIZES, LIST_TOOL, listArgs, parseIssue, readArgs, readIssueList } from './issues'
import { dueSlot, mailSinceSec, markMailed, newScheduleId, normalizeSchedule, passedSlot, recordRun, SCHEDULE_GRACE_MS, scheduleMailText, scheduleSkip, SCHEDULES_MAX, type Schedule, type ScheduleMailItem, type ScheduleRun, type ScheduleSkip } from './schedule'
import { applyWatchInput, CI_TOOL, ciEvents, freshEvents, issueEvents, mailEvents, markWatched, primeWatch, WATCH_EVENTS_MAX, WATCH_TICK_MS, watchText, type Watch, type WatchEvent } from './watch'
import type { PullRequest } from './types'
import { PROTOCOL_VERSION, type CoreCommand, type CoreEvent, type CoreEventBody, type CoreState } from './protocol'
import {
  adviceFor,
  agentBranches,
  agentSeatBlocker,
  openRun,
  isBusy,
  integrableTasks,
  canRedo,
  catalogContext,
  closeInterrupted,
  compareBase,
  modelInfoFor,
  openRouterFallback,
  planProblem,
  attachmentProblem,
  searchSupport,
  sendBlocker,
  summarizeSeat,
} from './selectors'
import {
  DEFAULT_SETTINGS,
  favoriteKey,
  manualCliSeatOn,
  NEW_MODEL_DAYS,
  NO_KEYS,
  NO_NEWS,
  normalizeSettings,
  type Conversation,
  type QueuedMessage,
  type Integration,
  type KeyReadiness,
  type ModelNews,
  type ModelsState,
  type NewModel,
  type RunRecord,
  type Settings,
  type Actor,
} from './types'

/** 0.6.27：自分の判断で席にする CLI（設定が変わったら、席の候補を読み直す） */
const MANUAL_CLI_KINDS = ['antigravity', 'gemini', 'kiro'] as const

/**
 * コア：会話の状態を持ち、実行（AIの呼び出し）を進める部分。
 * 画面には依存しない。受け取るのはコマンド、返すのはイベントだけ。
 * だから、画面を閉じても作り直しても実行は続き、開き直した画面は hello で途中経過を受け取れる。
 */
export interface Core {
  /** 保存してある会話と設定を読み込み、モデル一覧の取得を始める */
  init(): Promise<void>
  /** actor は、だれからのコマンドか（チームで動かすエンジンだけが渡す） */
  handle(command: CoreCommand, actor?: Actor): void
  getState(): CoreState
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** 画面に送る、作ったもの（画像・曲・3D・動画）の大きさの上限（バイト） */
const MAX_VIEW_BYTES = 40 * 1024 * 1024

export function createCore(platform: CorePlatform, emit: (event: CoreEvent) => void): Core {
  let seq = 0
  // カタログに、アプリに入れてある決まり（「調査係」の席は Web 検索をオン、など）を重ねてから使う
  const adapt = (catalog: Catalog): Catalog => withBuiltins(platform.catalog.adapt?.(catalog) ?? catalog)
  let state: CoreState = {
    protocol: PROTOCOL_VERSION,
    seq: 0,
    conversations: [],
    settings: DEFAULT_SETTINGS,
    models: {},
    keys: NO_KEYS,
    catalog: adapt(platform.catalog.bundled),
    news: NO_NEWS,
  }
  /** 接続先ID → モデルID → 初めて一覧で見た時刻（0 は、最初の取得のときからあったもの） */
  let firstSeen: Record<string, Record<string, number>> = {}
  const newId = (): string => crypto.randomUUID()

  const publish = (body: CoreEventBody): void => {
    seq += 1
    state = { ...state, seq }
    emit({ ...body, seq } as CoreEvent)
  }
  const publishSnapshot = (): void => {
    seq += 1
    state = { ...state, seq }
    emit({ type: 'snapshot', state, seq })
  }

  // ---- 保存（会話ごとに、前の書き込みが終わってから最新の内容を書く。タイマーは使わない） ----

  const saving = new Set<string>()
  const dirty = new Set<string>()

  function queueSave(id: string): void {
    if (saving.has(id)) {
      dirty.add(id)
      return
    }
    saving.add(id)
    void (async () => {
      try {
        do {
          dirty.delete(id)
          const conv = find(id)
          if (!conv) break
          // Google の検索の候補と出典は、PC の履歴に残さない（規約）
          await platform.storage.saveConversation(forStorage(conv))
        } while (dirty.has(id))
      } catch {
        // 保存に失敗しても、実行は止めない（次の変更でもう一度書く）
      } finally {
        saving.delete(id)
      }
    })()
  }

  // ---- 会話の更新 ----

  const find = (id: string): Conversation | undefined => state.conversations.find((c) => c.id === id)

  /** いま扱っているコマンドを送ってきた画面（コマンドを受け取って、その場で処理しているあいだだけ入る） */
  let origin: string | undefined
  /** いま扱っているコマンドを送ってきた人（チームで動かすエンジンでだけ入る。その場で処理しているあいだだけ） */
  let actor: Actor | undefined
  /** チームの予算で、上限が下がっている実行（実行の ID → どちらの上限か） */
  const teamCaps = new Map<string, 'member' | 'team'>()

  function updateConv(id: string, fn: (c: Conversation) => Conversation): void {
    const before = find(id)
    if (!before) return
    const after = { ...fn(before), updatedAt: Date.now() }
    state = { ...state, conversations: state.conversations.map((c) => (c.id === id ? after : c)) }
    // どの画面のコマンドで変わったかを添える（コマンドを受け取って、その場で変えたときだけ）
    publish({ type: 'conversation', conversation: after, ...(origin ? { by: origin } : {}) })
    queueSave(id)
  }

  const updateRun = (convId: string, runId: string, fn: (r: RunRecord) => RunRecord): void =>
    updateConv(convId, (c) => ({ ...c, runs: c.runs.map((r) => (r.id === runId ? fn(r) : r)) }))

  const setRunStatus = (convId: string, runId: string, status: RunStatus, patch: Partial<RunRecord> = {}): void => {
    updateRun(convId, runId, (r) => {
      const now = Date.now()
      const next: RunRecord = { ...r, ...patch, status: transitionRun(r.status, status) }
      // 予算で止まったとき：チームの予算か、メンバーごとの上限のせいなら、そう分かるようにする
      const scope = teamCaps.get(runId)
      if ((patch.budgetBlock || status === 'budget_exceeded') && scope) next.budgetScope = scope
      if (!isRunOpen(status)) teamCaps.delete(runId)
      // 計画が入れ替わったら、版を進める
      if (patch.plan !== undefined && patch.plan !== r.plan) next.planRev = (r.planRev ?? 0) + 1
      // 始めから終わりまでの時間を出せるように、終わった時刻と、ユーザーの操作を待っていた時間を控える
      if (!isRunAwaiting(r.status) && isRunAwaiting(status)) next.waitingSince = now
      // 人の判断で、先へ進めた（「効果を測る」の、人の手間）
      if (isRunAwaiting(r.status) && status === 'running' && !patch.autoApproved) next.effort = { ...r.effort, approvals: (r.effort?.approvals ?? 0) + 1 }
      if (isRunAwaiting(r.status) && !isRunAwaiting(status) && r.waitingSince !== undefined) {
        next.waitedMs = (r.waitedMs ?? 0) + Math.max(0, now - r.waitingSince)
        delete next.waitingSince
      }
      if (!isRunOpen(status) && next.endedAt === undefined) next.endedAt = now
      // エージェントが作業した実行が終わったら、成果の扱い（取り込む・ブランチのまま残す・捨てる）を、決めてもらう
      // 仕上げで、チャットの作業者の画像だけを合わせた実行も、取り込むものがある
      return !isRunOpen(status) && !next.integration && (next.board?.some((s) => s.agent) || next.finishing?.merged) ? { ...next, integration: { status: 'pending' } } : next
    })
    // 0.6.13：実行が終わったときだけ（読み込んだ古い実行では、しない）、合格していれば、自動で取り込む
    if (!isRunOpen(status)) autoIntegrateAfter(convId, runId)
    // 0.6.36：作業中に書いた「終わったら送る」の依頼を、前から1つ送る（この実行の片付けと、途中の話しかけを渡したあと）
    // （途中の話しかけ flushHeld が先に動けるよう、少し待つ。そちらが新しい実行を始めたら、その実行が終わったときに送る）
    if (!isRunOpen(status)) setTimeout(() => void flushQueue(convId), QUEUE_DELAY_MS)
  }

  /** 生成中の発言に断片を足す。保存はしない（発言が終わったときに全体を保存する）。 */
  function appendDelta(convId: string, entryId: string, text: string): void {
    state = {
      ...state,
      conversations: state.conversations.map((c) =>
        c.id === convId
          ? { ...c, entries: c.entries.map((e) => (e.id === entryId ? { ...e, content: e.content + text } : e)) }
          : c,
      ),
    }
    publish({ type: 'entry_delta', convId, entryId, text })
  }

  // ---- 設定 ----

  function updateSettings(patch: Partial<Settings>): void {
    const before = state.settings
    // 消した会話のぶんの利用額は、エンジンが控えるもの。設定の変更では、変えられない
    const settings = normalizeSettings({ ...before, ...patch, teamCarry: before.teamCarry })
    state = { ...state, settings }
    publish({ type: 'settings', settings })
    void platform.storage.saveSettings(settings).catch(() => undefined)
    // 取り直す間隔が変わったら、次の取り直しの時刻を組み直す
    if (settings.refreshHours !== before.refreshHours && refreshTimer !== undefined) scheduleRefresh()
    // 0.6.23：Google の CLI の席をオン・オフしたら、契約で動く席の候補を取り直す
    if (MANUAL_CLI_KINDS.some((kind) => manualCliSeatOn(settings, kind) !== manualCliSeatOn(before, kind))) void loadModels(CLI_PROVIDER_ID)
  }

  // ---- 接続先とモデル一覧 ----

  /**
   * 0.6.51：CLI のログインの状態（ログインの種類＝契約か API キーか）。CLI の席と作業者の一覧で、同じ結果を使う
   * （確かめるのに、CLI ごとに数秒かかるため。少しのあいだだけ覚えておく）
   */
  let statusCache: { at: number; value: Promise<CliStatus[]> } | undefined
  const sharedCliStatus = (): Promise<CliStatus[]> => {
    if (!platform.cliSeats) return Promise.resolve([])
    if (!statusCache || Date.now() - statusCache.at > 15_000) {
      const entry = { at: Date.now(), value: platform.cliSeats.status() }
      statusCache = entry
      // 0.6.52：覚える時間は、結果が届いた時から数える。失敗した結果は覚えない（CLI の席の一覧に、失敗と「読み直す」を出すため）
      entry.value.then(
        () => (entry.at = Date.now()),
        () => {
          if (statusCache === entry) statusCache = undefined
        },
      )
    }
    return statusCache.value
  }
  const sharedCliHost = platform.cliSeats ? { ...platform.cliSeats, status: sharedCliStatus } : undefined

  /** エージェントの席の「モデル一覧」は、設定画面で登録してあるエージェント。通信はしない */
  const agentProvider: Provider = {
    id: AGENT_PROVIDER_ID,
    async listModels() {
      const registered = (await platform.agents?.registered()) ?? []
      // 0.6.51：払い方（定額・従量）。このアプリが API キーを渡すか（keyBilled）と、CLI のログインの種類で決める。
      // 0.6.52：ログインの確かめは、CLI ごとに数秒〜25秒かかる。2秒で届かなければ、分からないまま一覧を出し、届いたら作り直す
      // （分からない CLI は unknown になり、自動では選ばれない）
      const pending = sharedCliStatus().then(
        (v): CliStatus[] | null => v,
        () => null,
      )
      const statuses = await Promise.race([pending, new Promise<undefined>((r) => setTimeout(r, 2_000))])
      // 作り直すのは、確かめが成功したときだけ（失敗が続いても、作り直しを繰り返さない）
      if (statuses === undefined) void pending.then((v) => v && loadModels(AGENT_PROVIDER_ID))
      return registered
        // 0.6.33：席にだけ使う CLI（GitHub Copilot CLI・Kiro CLI）は、作業者の候補に出さない
        .filter((a) => WORKER_AGENT_KINDS.includes(a.kind))
        .flatMap((a) => {
          const status = statuses?.find((s) => s.kind === a.kind)
          const billing = agentBilling(a.kind, a.keyBilled, status?.method)
          // 0.8.48：モデルの候補は、CLI の公式の一覧のコマンドで取れたもの（Codex CLI・Antigravity CLI）を先に使う。
          // API キー（従量）で動く Antigravity CLI には出さない（キーで使えるモデルの名前が、公式の文書に無いため。既定のモデルで動かす）
          const choices = a.kind === 'antigravity' && billing === 'key' ? [] : modelChoicesOf(status, AGENT_MODEL_CHOICES[a.kind])
          return [
            { id: a.kind, name: `${AGENT_LABEL[a.kind]}（${a.version}）`, agentIsolated: a.isolated === true, billing },
            // モデルを選べるエージェントは、モデルごとの候補も出す（席のモデルIDは「種類:モデル」）
            ...choices.map((model) => ({ id: `${a.kind}:${model.id}`, name: `${AGENT_LABEL[a.kind]}（${model.name}）`, agentIsolated: a.isolated === true, billing })),
          ]
        })
    },
    streamChat: () => Promise.reject(new Error('agent_unavailable')),
  }

  /** 契約で動く席（ログインしてある CLI）。席の候補は、ログインしてある CLI だけ */
  // 0.6.23：Google の CLI の席は、設定でオンにしたときだけ（既定はオフ）
  const cliProvider: Provider | undefined = sharedCliHost
    ? createCliSeatProvider({
        host: sharedCliHost,
        // 0.6.27：Gemini CLI は、設定でオンにしたときだけ（0.6.30 から、Antigravity CLI は設定なしで動く）
        googleLogin: (kind) => manualCliSeatOn(state.settings, kind),
        // 0.6.33：Kiro CLI の席は、設定でオンにしたときだけ
        // 0.6.34：Grok Build・Muse Code は、設定なしで席にできる（前の grokCliSeats・museCliSeats は、もう使わない）
        optIn: () => ({ kiro: state.settings.kiroCliSeats === true }),
      })
    : undefined

  const providers = new Map<string, Provider | undefined>()
  const resolveProvider = (id: string): Provider | undefined => {
    if (id === AGENT_PROVIDER_ID) return agentProvider
    if (id === CLI_PROVIDER_ID) return cliProvider
    // 0.6.45：まだ無い接続先（あとから足す接続先）は、覚えない
    if (!providers.get(id)) {
      const made = platform.provider(id)
      if (made) providers.set(id, made)
    }
    return providers.get(id)
  }

  /** 0.6.45：自分で足した接続先が変わったら、一覧を入れ替えて、作り置きを捨てる。新しく現れた接続先の id を返す */
  function applyCustomProviders(keys: KeyReadiness): string[] {
    const before = new Set(PROVIDER_META.map((m) => m.id))
    if (!setCustomProviders(keys.custom ?? [])) return []
    for (const id of [...providers.keys()]) if (isCustomProviderId(id)) providers.delete(id)
    return PROVIDER_META.map((m) => m.id).filter((id) => !before.has(id))
  }

  const modelLoadTickets = new Map<string, number>()

  function setModels(providerId: string, models: ModelsState): void {
    state = { ...state, models: { ...state.models, [providerId]: models } }
    publish({ type: 'models', providerId, models })
  }

  async function loadModels(providerId: string): Promise<void> {
    const meta = providerMeta(providerId)
    const provider = resolveProvider(providerId)
    if (!meta || !provider) return
    // 取得が重なったら、最後に始めたものの結果だけを使う
    const ticket = (modelLoadTickets.get(providerId) ?? 0) + 1
    modelLoadTickets.set(providerId, ticket)
    const isLatest = (): boolean => modelLoadTickets.get(providerId) === ticket
    if (meta.keyForModels && !state.keys.ready[providerId]) {
      setModels(providerId, { status: 'idle', list: [] })
      return
    }
    setModels(providerId, { status: 'loading', list: state.models[providerId]?.list ?? [] })
    try {
      const list = await provider.listModels()
      list.sort((a, b) => a.id.localeCompare(b.id))
      if (!isLatest()) return
      setModels(providerId, { status: 'ready', list })
      // 新しく現れたモデルを覚える（「新着」の印）。席の「新しい版」の知らせは、画面が、いまの一覧から名前で出す
      noteModels(providerId, list)
    } catch (err) {
      if (isLatest()) setModels(providerId, { status: 'error', list: [], error: errorText(err) })
    }
  }

  // ---- 新着のモデル ----

  const SEEN_BLOB = 'model-seen'

  function publishNews(dismissedAt: number = state.news.dismissedAt): void {
    const since = Date.now() - NEW_MODEL_DAYS * 86_400_000
    const items: NewModel[] = []
    for (const [providerId, seen] of Object.entries(firstSeen)) {
      const list = state.models[providerId]?.list ?? []
      for (const [modelId, seenAt] of Object.entries(seen)) {
        // 0 は最初の取得のときからあったもの。新着として扱うのは、そのあと現れて、まだ一覧にあるものだけ
        const model = seenAt > since ? list.find((m) => m.id === modelId) : undefined
        if (model) items.push({ providerId, modelId, name: model.name, seenAt })
      }
    }
    items.sort((a, b) => b.seenAt - a.seenAt || a.modelId.localeCompare(b.modelId))
    const news: ModelNews = { items, dismissedAt }
    state = { ...state, news }
    publish({ type: 'news', news })
  }

  /** 取り直した一覧を前回までの記録と比べ、新しく現れたモデルを覚える。 */
  function noteModels(providerId: string, list: { id: string }[]): void {
    const seen = { ...(firstSeen[providerId] ?? {}) }
    // 最初の取得では、全部を「前からあったもの」として覚える（全部が新着にならないように）
    const stamp = Object.keys(seen).length === 0 ? 0 : Date.now()
    let changed = false
    for (const m of list) {
      if (!(m.id in seen)) {
        seen[m.id] = stamp
        changed = true
      }
    }
    if (changed) {
      firstSeen = { ...firstSeen, [providerId]: seen }
      void platform.storage.saveBlob(SEEN_BLOB, { firstSeen, dismissedAt: state.news.dismissedAt }).catch(() => undefined)
    }
    // 一覧が変わっていなくても、出し直す（起動し直した直後は、保存してあった記録から新着を組み立てるため）
    publishNews()
  }

  function dismissNews(): void {
    const dismissedAt = Date.now()
    void platform.storage.saveBlob(SEEN_BLOB, { firstSeen, dismissedAt }).catch(() => undefined)
    publishNews(dismissedAt)
  }

  // ---- 定期的な取り直し ----

  let refreshTimer: ReturnType<typeof setTimeout> | undefined

  const loadAllModels = (): Promise<void[]> => Promise.all(PROVIDER_META.map((meta) => loadModels(meta.id)))

  async function refreshAll(): Promise<void> {
    await loadAllModels()
  }

  /** 設定した間隔で、モデル一覧を取り直す。間隔は時間単位なので、目に見えない窓でタイマーが遅れても困らない */
  function scheduleRefresh(): void {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      void refreshAll().finally(scheduleRefresh)
    }, state.settings.refreshHours * 3_600_000)
    // テストなどで、このタイマーだけのためにプロセスを生かし続けない
    ;(refreshTimer as { unref?: () => void }).unref?.()
  }

  // ---- 新しい版への切り替え（利用者がボタンで頼んだときだけ。0.5.4 から、自動では切り替えない） ----

  /** 席を、同じ系列の新しい版に切り替える。元のモデルは、戻せるように覚えておく。 */
  const switched = (seat: Seat, modelId: string): Seat => ({
    ...seat,
    modelId,
    switchedFrom: { modelId: seat.modelId, at: Date.now(), auto: false },
  })

  /** ユーザーがボタンで頼んだ切り替え。実行中・承認待ちの会話では、切り替えない（終わってから） */
  function switchSeat(convId: string, seatId: string): void {
    if (!editable(convId)) return
    updateConv(convId, (c) => ({
      ...c,
      seats: c.seats.map((seat) => {
        if (seat.id !== seatId) return seat
        const newer = adviceFor(seat, state.models).newer
        return newer ? switched(seat, newer.modelId) : seat
      }),
    }))
  }

  /** 切り替えを元に戻す。 */
  function undoSwitch(convId: string, seatId: string): void {
    if (!editable(convId)) return
    updateConv(convId, (c) => ({
      ...c,
      seats: c.seats.map((seat) =>
        seat.id === seatId && seat.switchedFrom
          ? {
              ...seat,
              providerId: seat.switchedFrom.providerId ?? seat.providerId,
              modelId: seat.switchedFrom.modelId,
              switchedFrom: undefined,
            }
          : seat,
      ),
    }))
  }

  /**
   * 「OpenRouter 経由で試す」：直接つないだ呼び出しが失敗した発言について、その席を OpenRouter の同じモデルに切り替え、
   * 同じ依頼をもう一度送る。ユーザーがボタンで頼んだときだけ行う（自動では切り替えない）。元に戻せるように、前の接続先を覚えておく。
   */
  function retryViaOpenRouter(convId: string, entryId: string): void {
    const conv = find(convId)
    const entry = conv?.entries.find((e) => e.id === entryId)
    const seat = conv?.seats.find((s) => s.id === entry?.seatId)
    // 失敗したあとで席を選び直していたら、何もしない
    if (!conv || !entry || !seat || !editable(convId) || seat.providerId !== entry.providerId || seat.modelId !== entry.modelId) return
    const modelId = openRouterFallback({ providerId: entry.providerId, modelId: entry.modelId, error: entry.error }, state)
    if (!modelId) return
    updateConv(convId, (c) => ({
      ...c,
      seats: c.seats.map((s) =>
        s.id === seat.id
          ? {
              ...s,
              providerId: 'openrouter',
              modelId,
              switchedFrom: { providerId: seat.providerId, modelId: seat.modelId, at: Date.now(), auto: false },
            }
          : s,
      ),
    }))
    const request = conv.entries.find((e) => e.runId === entry.runId && e.seatId === null)?.content
    if (request) void send(convId, request)
  }

  // ---- 役割のテンプレート ----

  /** 役割のテンプレートを当てはめる：席の表示名と役割の指示だけを書き換える（モデルは変えない）。 */
  function applyTemplate(convId: string, templateId: string): void {
    if (!editable(convId)) return
    const template = state.catalog.templates.find((tpl) => tpl.id === templateId)
    if (!template) return
    updateConv(convId, (c) => {
      const base = c.seats.find((s) => !isAgentSeat(s)) ?? defaultSeat(1)
      // エージェントの席にするときは、登録してあるエージェント（最初の1つ）を選ぶ。登録が無ければ、選ばないままにする
      // 0.6.51：定額と分かるものだけを選ぶ（API キーで動く作業者しか無ければ、選ばないままにする。料金がかかるため、利用者が選ぶ）
      const agentSeat = { providerId: AGENT_PROVIDER_ID, modelId: autoAgentModels()[0]?.id ?? '', webSearch: false, switchedFrom: undefined }
      const seats: Seat[] = template.seats.map((tpl, i) => {
        const seat: Seat = c.seats[i]
          ? { ...c.seats[i], name: tpl.name, role: tpl.role, webSearch: tpl.webSearch === true }
          : // 席が足りなければ、最初の席と同じモデルで足す（同じモデルを複数の席に座らせてよい）
            { ...base, id: newId(), name: tpl.name, role: tpl.role, webSearch: tpl.webSearch === true, switchedFrom: undefined }
        if (tpl.agent) return isAgentSeat(seat) ? seat : { ...seat, ...agentSeat }
        // エージェントでない席に、エージェントが座っていたら、ふつうのモデルに戻す
        return isAgentSeat(seat) ? { ...seat, providerId: base.providerId, modelId: base.modelId } : seat
      })
      // テンプレートより多い席は、そのまま残す
      const all = [...seats, ...c.seats.slice(template.seats.length)]
      const reviewerAt = template.seats.findIndex((tpl) => tpl.reviewer)
      const mode =
        template.mode === 'debate'
          ? applyModeChange(c.mode, { debate: true, ...(typeof template.parallel === 'boolean' ? { parallel: template.parallel } : {}) })
          : applyModeChange(c.mode, {
              roles: template.mode,
              // テンプレートの「同時に進める」（書いていなければ、マネージャー型はオン）
              ...(template.mode === 'manager' ? { parallel: template.parallel ?? true } : {}),
              ...(template.mode === 'manager'
                ? {
                    managerSeatId: all[0].id,
                    reviewerSeatId: reviewerAt >= 0 ? all[reviewerAt].id : null,
                    // エージェントの席があるテンプレートは、作業ごとに、作業者と違う会社のモデルでレビューする
                    ...(template.seats.some((s) => s.agent || s.reviewer) ? { autoReview: true } : {}),
                  }
                : {}),
            })
      return { ...c, seats: all, mode }
    })
  }

  /**
   * 「契約だけで始める」：API キーを使わずに、席を組む。
   * single＝契約で動く CLI の席が1つ。team＝マネージャー（契約で動く CLI）と、作業者（登録してある、契約で動くエージェント）。
   * 作業ごとの「別の会社のレビュー」は、ログインしてある、別の会社の CLI から選ぶ
   */
  /**
   * 自動で選んでよい、ログインしてある契約の CLI（モデルの一覧の順）。
   * 0.6.51：定額（契約のログイン）と分かるものだけ。API キーでログインしてある CLI・分からないものは、自動では選ばない（料金がかかるかもしれないため）
   */
  const autoCliModels = (): ModelInfo[] =>
    (state.models[CLI_PROVIDER_ID]?.list ?? []).filter((m) => !m.id.includes(':') && (CLI_SEAT_KINDS as readonly string[]).includes(m.id) && m.billing === 'plan')
  /** 0.6.51：自動で選んでよい作業者（定額と分かるもの。Gemini CLI・DeepSeek Harness など、API キーで動くものは選ばない） */
  const autoAgentModels = (): ModelInfo[] => (state.models[AGENT_PROVIDER_ID]?.list ?? []).filter((m) => !m.id.includes(':') && m.billing === 'plan')

  function startWithSubscription(convId: string, template: 'single' | 'team'): void {
    if (!editable(convId)) return
    // ログインしてあると分かる CLI だけを、自動で選ぶ（0.6.23：Google の CLI・0.6.26：Grok Build・Muse Code は、利用者が自分で席に座らせたときだけ。
    // 0.6.30：Antigravity CLI も、ログインが分からないので、自動では選ばない）
    const cli = autoCliModels()
    if (cli.length === 0) return
    const lead = cli.find((m) => m.id === 'claude') ?? cli[0]
    const agents = autoAgentModels().filter((m) => (CLI_SEAT_KINDS as readonly string[]).includes(m.id))
    updateConv(convId, (c) => {
      const plain = { webSearch: false, switchedFrom: undefined, tools: undefined, role: '' }
      const seat = (name: string, providerId: string, modelId: string): Seat => ({ id: newId(), name, providerId, modelId, ...plain })
      if (template === 'single') {
        return { ...c, seats: [seat(t.subscription.seatName, CLI_PROVIDER_ID, lead.id)], mode: applyModeChange(c.mode, { roles: 'off', debate: false, parallel: false }) }
      }
      const manager = seat(t.subscription.managerName, CLI_PROVIDER_ID, lead.id)
      // 作業者：契約で動くエージェント（無ければ、契約で動く CLI の、別の席。ファイルは書かず、文章で返す）
      const workers =
        agents.length > 0
          ? agents.slice(0, 2).map((a, i) => seat(t.subscription.workerName(i + 1), AGENT_PROVIDER_ID, a.id))
          : [seat(t.subscription.workerName(1), CLI_PROVIDER_ID, (cli.find((m) => m.id !== lead.id) ?? lead).id)]
      const seats = [manager, ...workers]
      const mode = applyModeChange(c.mode, { roles: 'manager', parallel: true, managerSeatId: manager.id, reviewerSeatId: null, autoReview: true })
      return { ...c, seats, mode }
    })
    // 0.6.36：1人で始めたら、次の新しい会話も、同じ CLI ですぐ話せるようにする（前に選んだモデルが無いときだけ）
    if (template === 'single' && !knownLastSeat()) updateSettings({ lastSeat: { providerId: CLI_PROVIDER_ID, modelId: lead.id } })
  }

  function toggleFavorite(providerId: string, modelId: string): void {
    const key = favoriteKey(providerId, modelId)
    const favorites = state.settings.favorites.includes(key)
      ? state.settings.favorites.filter((f) => f !== key)
      : [...state.settings.favorites, key]
    updateSettings({ favorites })
  }

  /** キーの状態を取り直し、使える・使えないが変わった接続先のモデル一覧を取り直す。 */
  async function refreshKeys(): Promise<void> {
    let keys: KeyReadiness
    try {
      keys = await platform.keyReadiness()
    } catch {
      keys = NO_KEYS
    }
    const before = state.keys
    const added = applyCustomProviders(keys)
    state = { ...state, keys }
    publish({ type: 'keys', keys })
    for (const meta of PROVIDER_META) {
      if (added.includes(meta.id) || (meta.keyForModels && !!before.ready[meta.id] !== !!keys.ready[meta.id])) void loadModels(meta.id)
    }
  }

  // ---- 会話と席 ----

  /** 前に選んだモデル（その接続先が、いまもあるとき） */
  const knownLastSeat = (): Settings['lastSeat'] => {
    const last = state.settings.lastSeat
    return last && providerMeta(last.providerId) ? last : undefined
  }

  function defaultSeat(index: number): Seat {
    const known = knownLastSeat()
    // 0.6.36：まだモデルを選んだことが無く、ログインしてある契約の CLI があれば、それで始める（最初から話せる）
    const cli = known ? undefined : autoCliModels()
    const lead = cli?.find((m) => m.id === 'claude') ?? cli?.[0]
    if (lead && index === 1) return { id: newId(), name: t.subscription.seatName, providerId: CLI_PROVIDER_ID, modelId: lead.id, role: '' }
    return {
      id: newId(),
      name: t.seats.defaultName(index),
      providerId: known?.providerId ?? PROVIDER_META[0].id,
      modelId: known?.modelId ?? '',
      role: '',
    }
  }

  /**
   * いまある席に足す、新しい席（既にある名前と重ならない番号を選ぶ）。
   * 0.6.51：接続先とモデルは、同じ会話の最後の席（作業者でないもの）に合わせる。前は、ほかの会話で最後に選んだモデルを使っていたので、
   * CLI（定額）だけの会話に、API（従量）の席が入ることがあった
   */
  function nextSeat(existing: Seat[]): Seat {
    let n = existing.length + 1
    while (existing.some((s) => s.name === t.seats.defaultName(n))) n++
    const seat = defaultSeat(n)
    // 0.6.52：設定でオンにする CLI（Gemini CLI・Kiro CLI）の席は写さない（規約の確かめを、席にするたびに出すため）
    const like = [...existing].reverse().find((s) => !isAgentSeat(s) && !isManualCliSeat(s) && s.modelId)
    return like ? { ...seat, providerId: like.providerId, modelId: like.modelId } : seat
  }

  /**
   * 進め方を選ぶ：設定を変えて、その進め方に要る数の席を用意する（1対1なら、2つ目からの席は、しまっておく）。
   * 席には、その進め方のテンプレート（最初のもの）の、表示名と、役割の指示を入れる。自分で書いたものは、変えない
   */
  function chooseMode(convId: string, choice: ModeChoice): void {
    if (!editable(convId) || !MODE_CHOICES.includes(choice)) return
    updateConv(convId, (c) => {
      const templates = state.catalog.templates
      const { seats, bench, mode } = arrangeFor(c, choice, { makeSeat: nextSeat, template: defaultTemplate(templates, choice)?.seats, stock: templateStock(templates) })
      const next: Conversation = { ...c, seats, mode, bench }
      if (bench.length === 0) delete next.bench
      return next
    })
  }

  function newConversation(id: string): void {
    if (find(id)) return
    const now = Date.now()
    const conv: Conversation = {
      id,
      title: t.sidebar.untitled,
      createdAt: now,
      updatedAt: now,
      seats: [defaultSeat(1)],
      // 0.6.14：差し戻しの上限は、設定の既定から（無制限も）
      mode: { ...DEFAULT_MODE, maxRejects: state.settings.defaultMaxRejects },
      budgetUsd: state.settings.defaultBudgetUsd,
      entries: [],
      runs: [],
    }
    state = { ...state, conversations: [conv, ...state.conversations] }
    publish({ type: 'conversation', conversation: conv })
    queueSave(id)
  }

  /** 0.6.42：一覧での置き場所（後回し・片づけた・ふだんに戻す）。auto は、PR がマージされた・閉じられたので片づけた */
  function shelve(id: string, kind: 'later' | 'done' | null, auto?: 'merged' | 'closed'): void {
    if (!find(id)) return
    updateConv(id, (c) => {
      const { shelf: _s, ...rest } = c
      return kind ? { ...rest, shelf: { kind, at: Date.now(), ...(auto ? { auto } : {}) } } : rest
    })
  }

  function removeConversation(id: string): void {
    const conv = find(id)
    if (!conv) return
    stop(id)
    // チームで動かしているとき：消す会話で、今月使ったぶんを控える（消しても、予算の計算から抜けないように）
    if (state.team) {
      const teamCarry = carryAfterRemoval(state.settings.teamCarry, conv, Date.now())
      if (teamCarry !== state.settings.teamCarry) {
        const settings = { ...state.settings, ...(teamCarry ? { teamCarry } : {}) }
        if (!teamCarry) delete settings.teamCarry
        state = { ...state, settings }
        publish({ type: 'settings', settings })
        void platform.storage.saveSettings(settings).catch(() => undefined)
      }
    }
    state = { ...state, conversations: state.conversations.filter((c) => c.id !== id) }
    publish({ type: 'conversation_removed', id })
    void (async () => {
      // エージェントの成果の扱いを決めていない実行は、作業用のコピーだけ片付けて、ブランチは残す（勝手には捨てない）
      for (const run of conv.runs) {
        if (run.board?.some((s) => s.agent) && (!run.integration || run.integration.status === 'pending')) {
          await platform.agents?.cleanup(id, run.id, false).catch(() => undefined)
        }
      }
      await platform.storage.deleteConversation(id).catch(() => undefined)
    })()
    // 会話が1つも無い状態にはしない
    if (state.conversations.length === 0) newConversation(newId())
  }

  /** 実行中と、承認待ち・判断待ちの間は、席とモードを変えられない */
  const editable = (convId: string): boolean => {
    const conv = find(convId)
    return !!conv && !conv.runs.some((r) => r.status === 'running' || isRunAwaiting(r.status))
  }

  function updateSeat(convId: string, seatId: string, patch: Partial<Omit<Seat, 'id'>>): void {
    // ユーザーが自分でモデル（や接続先）を選び直した席は、切り替えの記録（元に戻す）を消す
    const picked = patch.modelId !== undefined || patch.providerId !== undefined
    const before = find(convId)?.seats.find((s) => s.id === seatId)
    // チャットの席をエージェントにしたとき、テンプレートのままの役割（「調査の担当」「執筆の担当」など）が残っていると、
    // エージェントが、その役割に従って、ファイルを変えずに報告だけで終えることがある。テンプレートのままの役割だけ外す（自分で書いた役割は残す）
    const chatRoles = new Set(state.catalog.templates.flatMap((tpl) => tpl.seats.filter((s) => !s.agent).map((s) => s.role)))
    const toAgent = patch.providerId === AGENT_PROVIDER_ID && !!before && !isAgentSeat(before) && patch.role === undefined && !!before.role && chatRoles.has(before.role)
    const extra: Partial<Seat> = { ...(picked ? { switchedFrom: undefined } : {}), ...(toAgent ? { role: undefined } : {}) }
    updateConv(convId, (c) => ({
      ...c,
      seats: c.seats.map((s) => (s.id === seatId ? { ...s, ...patch, ...extra } : s)),
    }))
    if (patch.modelId || patch.providerId) {
      const seat = find(convId)?.seats.find((s) => s.id === seatId)
      // エージェントの席と、Google の CLI の席（0.6.23。座らせるたびに、規約の注意を出すため）は、新しい席の初期値にはしない
      if (seat?.modelId && !isAgentSeat(seat) && !isManualCliSeat(seat)) updateSettings({ lastSeat: { providerId: seat.providerId, modelId: seat.modelId } })
    }
  }

  // ---- 実行 ----

  const controllers = new Map<string, AbortController>()

  // ---- 道具 ----

  /** 道具の出どころ（文書と表・記憶・画像・MCP）。それぞれの機能が、ここに足す */
  const toolSources: ToolSource[] = [...(platform.toolSources ?? [])]
  /** 外のサービス（MCP）のサーバーの様子（引数の形も入った、全部。画面には、引数の形を外した写しを渡す） */
  let mcpServers: McpServerView[] = []
  if (platform.mcp) toolSources.push(mcpToolSource(() => mcpServers, platform.mcp.call))
  async function loadMcp(): Promise<void> {
    if (!platform.mcp) return
    try {
      mcpServers = await platform.mcp.servers()
    } catch {
      mcpServers = []
    }
    const servers = forScreens(mcpServers)
    state = { ...state, mcp: servers }
    publish({ type: 'mcp', servers })
    // 定義（説明・引数の形）が変わった道具は、「たずねずに動かす」を取り消す（人が確かめ直してから、また選んでもらう）
    const changed = mcpServers.flatMap((s) => s.tools.filter((tool) => tool.changed).map((tool) => toolKey(mcpGroup(s.id), mcpToolName(s.id, tool.name))))
    const always = state.settings.toolAlways ?? []
    if (changed.some((key) => always.includes(key))) updateSettings({ toolAlways: always.filter((key) => !changed.includes(key)) })
  }
  // ---- 文書と表（会話の中に置く。会話と一緒に、保存される） ----

  const docsOf = (convId: string): Doc[] => find(convId)?.docs ?? []
  const changeDocs: ChangeDocs = (convId, fn) => {
    const conv = find(convId)
    if (!conv) return
    const next = fn(conv.docs ?? [])
    if (next) updateConv(convId, (c) => ({ ...c, docs: next }))
  }
  toolSources.push(docsToolSource({ docs: docsOf, change: changeDocs, now: () => Date.now() }))

  /** 人が直すときの、名前（チームでは、その人の名前） */
  const editorName = (): string => actor?.name ?? t.userName

  function newDoc(convId: string, kind: 'doc' | 'sheet'): void {
    changeDocs(convId, (docs) => {
      const made = createDoc(docs, { kind, title: t.docs.untitled[kind], content: '', by: editorName(), now: Date.now() })
      return made.ok ? made.docs : null
    })
  }

  function saveDoc(convId: string, docId: string, content: string | undefined, title: string | undefined): void {
    changeDocs(convId, (docs) => {
      const doc = docs.find((d) => d.id === docId)
      const next = doc ? updateDoc(doc, { ...(content !== undefined ? { content } : {}), ...(title !== undefined ? { title } : {}), by: editorName(), now: Date.now() }) : null
      return next?.ok ? docs.map((d) => (d.id === docId ? next.doc : d)) : null
    })
  }

  function restoreDocTo(convId: string, docId: string, rev: number): void {
    changeDocs(convId, (docs) => {
      const doc = docs.find((d) => d.id === docId)
      const next = doc ? restoreDoc(doc, rev, editorName(), Date.now()) : null
      return next?.ok ? docs.map((d) => (d.id === docId ? next.doc : d)) : null
    })
  }

  function removeDoc(convId: string, docId: string): void {
    changeDocs(convId, (docs) => (docs.some((d) => d.id === docId) ? docs.filter((d) => d.id !== docId) : null))
  }

  /** マネージャー型：終わった作業の成果物を、文書として残す（あとのターンでも、読めるように） */
  function keepDeliverables(convId: string, runId: string, plan: Plan, board: TaskState[]): void {
    const conv = find(convId)
    if (!conv) return
    for (const state of board) {
      if (state.status !== 'done' || !state.deliverable?.trim()) continue
      const task = plan.tasks.find((x) => x.id === state.taskId)
      const seatName = conv.seats.find((s) => s.id === task?.seatId)?.name ?? t.userName
      const line = (task?.instruction ?? '').split('\n')[0].trim()
      // 長い指示は、切ったことが分かるように「…」を付ける（「## 0.1.0」が「## 0」に見えないように）
      const head = line.length > 40 ? `${line.slice(0, 39)}…` : line
      changeDocs(convId, (docs) => saveDeliverable(docs, { runId, taskId: state.taskId, title: t.docs.deliverableTitle(state.taskId, head), content: state.deliverable!, by: seatName, now: Date.now() }))
    }
  }

  // ---- 画像の生成（作った画像は、PC の中に保存する。会話には、小さい写しを入れる） ----

  if (platform.images) {
    toolSources.push(
      imageToolSource({
        platform: platform.images,
        ...(platform.gen ? { gen: platform.gen } : {}),
        catalog: () => state.catalog,
        settings: () => state.settings,
        ready: (providerId) => !state.keys.locked && state.keys.ready[providerId] === true,
        conv: (convId) => find(convId),
        load: (convId, fileId) => (platform.attachments ? platform.attachments.load(convId, fileId) : Promise.reject(new Error('attachments_unavailable'))),
        add: (convId, make) => {
          const conv = find(convId)
          const image = conv ? make(conv.images ?? []) : null
          if (image) updateConv(convId, (c) => ({ ...c, images: [...(c.images ?? []), image] }))
          return image
        },
        // その実行で、あと使える額（終わった発言のぶんだけを引く。目安）
        budgetLeft: (convId, runId) => {
          const conv = find(convId)
          return conv ? budgetOf(conv) - sumTotals(conv.entries.filter((e) => e.runId === runId)).costUsd : undefined
        },
        now: () => Date.now(),
      }),
    )
  }

  // ---- 生成の道具（音楽・3D・動画。作ったものは、PC の中に保存する） ----

  if (platform.gen) {
    toolSources.push(
      genToolSource({
        platform: platform.gen,
        catalog: () => state.catalog,
        settings: () => state.settings,
        ready: (providerId) => !state.keys.locked && state.keys.ready[providerId] === true,
        conv: (convId) => find(convId),
        load: (convId, fileId) => (platform.attachments ? platform.attachments.load(convId, fileId) : Promise.reject(new Error('attachments_unavailable'))),
        add: (convId, make) => {
          const conv = find(convId)
          const item = conv ? make(conv.images ?? []) : null
          if (item) updateConv(convId, (c) => ({ ...c, images: [...(c.images ?? []), item] }))
          return item
        },
        budgetLeft: (convId, runId) => {
          const conv = find(convId)
          return conv ? budgetOf(conv) - sumTotals(conv.entries.filter((e) => e.runId === runId)).costUsd : undefined
        },
        now: () => Date.now(),
      }),
    )
  }

  /** 作った画像の、元の大きさのものを、頼んだ画面に送る（状態には入れない） */
  async function viewImage(convId: string, imageId: string): Promise<void> {
    const image = find(convId)?.images?.find((i) => i.id === imageId)
    if (!image || !platform.attachments) return
    // とても大きいもの（長い動画など）は、画面に送らない（ファイルは、作業場所に置くか、フォルダから開く）
    if (image.file.size > MAX_VIEW_BYTES) return
    try {
      const data = await platform.attachments.load(convId, image.file.id)
      publish({ type: 'image_view', convId, imageId, mime: image.file.mime, data })
    } catch {
      // 読めなければ、何もしない（画面は、小さい写しのまま）
    }
  }

  // ---- 記憶（PC の中の Markdown のメモ。運営のサーバーには、送らない） ----

  const memoryStore = platform.memory
  /** メモの読み書きは、1つずつ順に行う（同時に書いて、片方が消えないように） */
  let memoryQueue: Promise<unknown> = Promise.resolve()

  /** メモを全部読んで、状態に入れる（人が、メモのファイルを手で直していても、ここで拾う） */
  async function loadMemory(): Promise<void> {
    if (!memoryStore) return
    const scopes: MemoryScope[] = []
    try {
      const keys = await memoryStore.list()
      for (const key of [GLOBAL_SCOPE, ...keys.filter((k) => k !== GLOBAL_SCOPE)]) {
        const parsed = parseMemory(await memoryStore.load(key))
        // 全体の記憶は、空でも出す。作業場所の記憶は、中身があるものだけ
        if (key === GLOBAL_SCOPE) scopes.push({ key, label: '', items: parsed.items })
        else if (parsed.items.length > 0) scopes.push({ key, label: parsed.label || key, items: parsed.items })
      }
    } catch {
      // 読めなければ、いまの状態のまま
      return
    }
    state = { ...state, memory: scopes }
    publish({ type: 'memory', memory: scopes })
  }

  /** メモを1つ、読んで・直して・書く。fn が、同じ並びを返したら、書かない */
  function changeMemory<T>(key: string, label: string, fn: (items: MemoryItem[]) => { items: MemoryItem[]; result: T }): Promise<T | undefined> {
    if (!memoryStore) return Promise.resolve(undefined)
    const work = memoryQueue.then(async () => {
      const parsed = parseMemory(await memoryStore.load(key))
      const { items, result } = fn(parsed.items)
      if (items !== parsed.items) {
        // 空になった作業場所のメモは、ファイルごと消す（全体のメモは、空でも残す）
        if (items.length === 0 && key !== GLOBAL_SCOPE) await memoryStore.remove(key)
        else await memoryStore.save(key, formatMemory(key === GLOBAL_SCOPE ? t.memory.globalTitle : parsed.label || label || key, items))
        await loadMemory()
      }
      return result
    })
    memoryQueue = work.catch(() => undefined)
    return work.catch(() => undefined)
  }

  /** 範囲の名前から、画面に出す名前を決める。知らない範囲（まだメモが無い作業場所）は、その会話の作業場所と合うときだけ */
  function memoryLabel(scope: string, convId?: string): string | null {
    if (scope === GLOBAL_SCOPE) return ''
    const known = state.memory?.find((m) => m.key === scope)
    if (known) return known.label
    const conv = convId ? find(convId) : undefined
    const ws = conv ? workspaceScopeOf(conv) : null
    return ws && ws.key === scope ? ws.label : null
  }

  async function addToMemory(scope: string, text: string, convId?: string): Promise<AddOutcome> {
    const label = memoryLabel(scope, convId)
    if (label === null) return { ok: false, reason: 'empty' }
    const outcome = await changeMemory<AddOutcome>(scope, label, (items) => {
      const result = addMemory(items, text, today())
      return { items: result.ok ? result.items : items, result }
    })
    return outcome ?? { ok: false, reason: 'empty' }
  }

  function editMemory(scope: string, id: string, text: string): void {
    const clean = tidy(text)
    // 鍵らしいものは、手で直すときも、覚えない
    if (!clean || looksSecret(clean) || memoryLabel(scope) === null) return
    void changeMemory(scope, memoryLabel(scope) ?? '', (items) => ({
      items: items.some((i) => i.id === id && i.text !== clean) ? items.map((i) => (i.id === id ? { ...i, text: clean } : i)) : items,
      result: undefined,
    }))
  }

  function removeMemory(scope: string, id: string): void {
    if (memoryLabel(scope) === null) return
    void changeMemory(scope, memoryLabel(scope) ?? '', (items) => ({ items: items.some((i) => i.id === id) ? items.filter((i) => i.id !== id) : items, result: undefined }))
  }

  /** 記憶を、全部消す（scope があれば、その範囲だけ） */
  function clearMemory(scope?: string): void {
    for (const m of state.memory ?? []) {
      if (scope !== undefined && m.key !== scope) continue
      void changeMemory(m.key, m.label, (items) => ({ items: items.length > 0 ? [] : items, result: undefined }))
    }
  }

  /** 最初の送信のときに、その会話に添える記憶を選ぶ（関係するものだけ。AI は呼ばない） */
  async function pinMemory(convId: string, query: string): Promise<void> {
    await memoryQueue
    await loadMemory()
    const conv = find(convId)
    if (!conv || conv.memoryOff || conv.memory !== undefined) return
    const used = selectMemories(scopesFor(conv, state.memory ?? []), query)
    // 選ぶものが無いあいだは、決めない（あとで記憶が増えたら、次の送信で選ぶ）
    if (used.length > 0) updateConv(convId, (c) => ({ ...c, memory: used }))
  }

  const needsMemoryPin = (conv: Conversation): boolean => !!memoryStore && !conv.memoryOff && conv.memory === undefined

  /** その会話で、記憶を使うか。オフにすると、添えている記憶も外す。オンに戻すと、次の送信で選び直す */
  function useMemory(convId: string, on: boolean): void {
    if (!editable(convId)) return
    updateConv(convId, (c) => {
      const { memory: _memory, memoryOff: _off, ...rest } = c
      return on ? rest : { ...rest, memoryOff: true }
    })
  }

  /** 0.5.6：その会話で「動かして確かめる」をするか（既定はする。切ると、確認はいつもどおり。次に始める確認から効く） */
  function usePlayCheck(convId: string, on: boolean): void {
    if (!editable(convId)) return
    updateConv(convId, (c) => {
      const { playCheckOff: _off, ...rest } = c
      return on ? rest : { ...rest, playCheckOff: true }
    })
  }

  /**
   * 0.6.13：その会話で、合格したら自動で取り込むか。設定と同じにしたら、会話の値は持たない（設定のとおりに戻る）。
   * 実行の途中でも変えられる（実行が終わったときの値で、決める）
   */
  /** 0.6.14：止めずに、人に知らせる（同じ条件で不合格が続いた・予算が無制限で費用が大きく増えた）。動いている実行だけ */
  function watchRun(convId: string, runId: string): void {
    const conv = find(convId)
    const run = conv?.runs.find((r) => r.id === runId)
    if (!conv || !run || !isRunOpen(run.status)) return
    const cost = sumTotals(conv.entries.filter((e) => e.runId === runId)).costUsd
    const found = newWatches(run, cost, !Number.isFinite(budgetOf(conv)), Date.now())
    if (found.length > 0) updateRun(convId, runId, (r) => ({ ...r, watch: [...(r.watch ?? []), ...found] }))
  }

  function closeWatch(convId: string, runId: string): void {
    updateRun(convId, runId, (r) => (r.watch?.some((w) => !w.noticed) ? { ...r, watch: r.watch.map((w) => ({ ...w, noticed: true })) } : r))
  }

  /** 0.6.14：この会話だけの上限。-1 は無制限、null は設定のとおりに戻す。知らない項目・範囲の外の値は、範囲に収める */
  function setConvLimits(convId: string, patch: Partial<Record<string, number | null>>): void {
    if (!find(convId) || !patch || typeof patch !== 'object') return
    updateConv(convId, (c) => {
      const next: Record<string, number> = { ...(c.limits ?? {}) }
      for (const key of LIMIT_KEYS) {
        if (!(key in patch)) continue
        const v = patch[key]
        if (v === null) delete next[key]
        else {
          const read = limitOrUnlimited(v, LIMIT_RANGES[key])
          if (read !== undefined) next[key] = read
        }
      }
      const { limits: _old, ...rest } = c
      return Object.keys(next).length > 0 ? { ...rest, limits: next } : rest
    })
  }

  function useAutoIntegrate(convId: string, on: boolean): void {
    if (!find(convId)) return
    updateConv(convId, (c) => {
      const { autoIntegrate: _auto, ...rest } = c
      return on === (state.settings.autoIntegrate !== false) ? rest : { ...rest, autoIntegrate: on }
    })
  }

  function dropMemory(convId: string, id: string): void {
    if (!editable(convId)) return
    updateConv(convId, (c) => (c.memory?.some((m) => m.id === id) ? { ...c, memory: c.memory.filter((m) => m.id !== id) } : c))
  }

  if (memoryStore) {
    toolSources.push(
      memoryToolSource({
        available: () => true,
        suggest: () => state.settings.memorySuggest !== false,
        add: (convId, where, text) => {
          const conv = find(convId)
          const ws = conv ? workspaceScopeOf(conv) : null
          return addToMemory(where === 'workspace' && ws ? ws.key : GLOBAL_SCOPE, text, convId)
        },
      }),
    )
  }

  /** 人の承認を待っている道具：承認の番号 → 答えを受け取る関数 */
  const waitingTools = new Map<string, (allow: boolean) => void>()

  /** その席に見せる道具（いまの会話と、設定から） */
  function toolsOf(convId: string, seat: Seat): AppTool[] {
    const conv = find(convId)
    if (!conv) return []
    const groups = seatToolGroups(seat, state.settings)
    // 0.6.15：言葉で開く道具は、組の設定に関わらず、作業場所のある会話の、チャットの席に見せる（エージェントには中継で渡す）
    const open = openable(conv) && !isAgentSeat(seat) ? openTools() : []
    if (groups.length === 0) return open
    return uniqueTools([...toolSources.flatMap((source) => source.tools(conv, seat, groups)), ...open])
  }

  /** 0.6.15：言葉で開く道具（API キーの席）。会話の中で開く・止めるだけなので、承認は聞かない（初めての作業場所の同意は、画面のカードで聞く） */
  function openTools(): AppTool[] {
    return openToolSpecs().map((spec) => ({
      spec,
      approval: 'none' as const,
      run: async (input: Record<string, unknown>, ctx: { convId: string; entryId: string }) => {
        const action = openActionOf(spec.name)
        if (!action) return { content: TOOL_UNKNOWN_NOTE, isError: true }
        const target = typeof input.target === 'string' ? input.target.slice(0, 120) : undefined
        // 0.6.16：開く1つのファイル（場所の中の相対パスだけ。中にあるか・種類は Rust が確かめる）
        const file = action === 'open' ? fileArg(input.file) : undefined
        if (file === false) return { content: 'Refused: `file` must be a relative path inside the folder (no `..`, no drive or absolute path), or "?" for the list.', isError: true }
        const out = await openByChat(ctx.convId, action, target, ctx.entryId, file)
        return { content: out.content, ...(out.isError ? { isError: true } : {}) }
      },
    }))
  }

  /** エンジンに渡す、道具の窓口。承認が要る道具は、ここで、人の承認（tool_decide）を待つ */
  function toolHost(convId: string): ToolHost | undefined {
    if (toolSources.length === 0) return undefined
    return {
      toolsFor: (seat) => toolsOf(convId, seat).map((t) => t.spec),
      noteFor: (seat, runId) => {
        const conv = find(convId)
        if (!conv) return undefined
        const groups = seatToolGroups(seat, state.settings)
        const notes = toolSources.map((source) => source.note?.(conv, seat, groups, runId)).filter((n): n is string => !!n?.trim())
        if (openable(conv) && !isAgentSeat(seat)) notes.push(OPEN_TOOLS_NOTE)
        return notes.length > 0 ? notes.join('\n\n') : undefined
      },
      // 0.6.18（ISSUES 348）：返事の言い分（止めた・開いた・戻した）を、本当の様子で確かめる。食い違えば1行を足して、AI に返す
      verify: async (seat, entryId) => {
        const conv = find(convId)
        if (!conv || isAgentSeat(seat)) return undefined
        const notes = await checkEntryClaims(convId, entryId)
        const lines = notes.map((n) => claimCheckText(n)).filter((l): l is string => !!l)
        return lines.length > 0 ? claimCheckCue(lines) : undefined
      },
      run: async (seat, call, hooks) => {
        const tool = toolsOf(convId, seat).find((t) => t.spec.name === call.name)
        if (!tool) return { content: TOOL_UNKNOWN_NOTE, isError: true }
        const ctx = {
          convId,
          seat,
          runId: hooks.runId,
          entryId: hooks.entryId,
          signal: hooks.signal,
          ...(hooks.taskId ? { taskId: hooks.taskId } : {}),
          ...(hooks.budgetLeft !== undefined ? { budgetLeft: hooks.budgetLeft } : {}),
        }
        // 動かせないと分かっているもの（空・覚えられないもの、など）は、人にたずねる前に、断る
        const refused = tool.precheck?.(call.input, ctx)
        if (refused) return refused
        if (needsApproval(tool, state.settings)) {
          const approval = makeApproval(newId(), tool, call.input, ctx, Date.now())
          updateConv(convId, (c) => ({ ...c, approvals: [...(c.approvals ?? []), approval] }))
          hooks.awaiting()
          const allow = await new Promise<boolean>((resolve) => {
            waitingTools.set(approval.id, resolve)
            // 停止を押したら、待つのをやめる
            hooks.signal?.addEventListener('abort', () => resolve(false), { once: true })
          })
          waitingTools.delete(approval.id)
          updateConv(convId, (c) => {
            const approvals = (c.approvals ?? []).filter((a) => a.id !== approval.id)
            const { approvals: _old, ...rest } = c
            return approvals.length > 0 ? { ...rest, approvals } : rest
          })
          hooks.resumed()
          if (hooks.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
          if (!allow) return { content: TOOL_DENIED_NOTE, denied: true }
        }
        return tool.run(call.input, ctx)
      },
    }
  }

  /** 承認待ちの道具に、答える。always は、「これからは、たずねずに動かしてよい」（そう選べる道具だけ） */
  function decideTool(convId: string, approvalId: string, allow: boolean, always: boolean): void {
    const approval = find(convId)?.approvals?.find((a) => a.id === approvalId)
    const resolve = waitingTools.get(approvalId)
    if (!approval || !resolve) return
    if (allow && always && approval.canAlways) {
      const key = toolKey(approval.group, approval.tool)
      if (!(state.settings.toolAlways ?? []).includes(key)) updateSettings({ toolAlways: [...(state.settings.toolAlways ?? []), key] })
    }
    resolve(allow)
  }

  /** 停止：その会話で実行中の通信をすべて中断する。 */
  function stop(convId: string): void {
    controllers.get(convId)?.abort()
    talks.get(convId)?.abort()
  }

  /** いまの会話の状態から、エンジンに渡す実行の設定を作る。 */
  function contextOptions(conv: Conversation, runId: string, signal: AbortSignal): RunContextOptions {
    // 同じ実行の前半（計画など）で使った額を引き継ぐ
    const spentUsd = sumTotals(conv.entries.filter((e) => e.runId === runId)).costUsd
    // チームで動かしているとき：チームの今月の予算と、始めた人の上限の、残りを超えないようにする
    const cap = teamCap(state.team, teamSpend(state.conversations, state.settings.teamCarry, Date.now()), conv.runs.find((r) => r.id === runId)?.by, spentUsd)
    const exhausted = !!cap && cap.left <= 0
    // 0.6.14：予算が無制限なら Infinity（使った額は、今までどおり数える）
    const budget = budgetOf(conv)
    if (cap && (exhausted || cap.usd < budget)) teamCaps.set(runId, cap.scope)
    else teamCaps.delete(runId)
    return {
      runId,
      seats: conv.seats,
      transcript: conv.entries,
      resolveProvider,
      // 使い切っているときは、残りを負にして、料金の見積もりができない呼び出しも、始めさせない
      budgetUsd: exhausted ? spentUsd - 1 : cap ? Math.min(budget, cap.usd) : budget,
      spentUsd,
      // 出力上限：設定で数を決めていれば、その数。0（自動）なら、モデルごとの目安（カタログから）を使い、予算に合わせて下げる
      maxTokens: state.settings.maxOutputTokens > 0 ? state.settings.maxOutputTokens : undefined,
      autoMaxTokens: (seat) => autoOutputLimit(state.catalog, seat.modelId, modelInfoFor(seat, state.models)?.reasoning),
      // キャッシュの単価は、モデルの一覧に無ければ、カタログの倍率から
      modelInfo: (seat) => withCachePrices(modelInfoFor(seat, state.models), vendorOfSeat(seat), state.catalog),
      // Web 検索：対応している席でだけ頼む。料金は、応答に含まれる接続先（OpenRouter）を除いて、回数×単価で数える
      canSearch: (seat) => searchSupport(seat, state.models).ok,
      searchPrice: (seat) => (providerMeta(seat.providerId)?.webSearch?.costIncluded ? 'included' : searchPriceOf(state.catalog, seat.providerId, seat.modelId)),
      // 「検索を使った呼び出し1回ごと」に数える世代は、1回の呼び出しで、多くても1回ぶん
      maxSearches: (seat) => (searchBilledPerPrompt(seat.providerId, seat.modelId) ? 1 : MAX_SEARCHES_PER_CALL),
      // 添付：中身は、送るときに読む。その席に送れないもの（あとで席を替えた場合など）は省く
      loadAttachment: (ref) => (platform.attachments ? platform.attachments.load(conv.id, ref.id) : Promise.reject(new Error('attachments_unavailable'))),
      acceptsAttachment: (seat, ref) => attachmentProblem(seat, ref, state.models) === null,
      // エージェント：起動するのは Rust 側。ここから渡すのは「どの作業を、どのエージェントで、どんな指示で」だけ
      agents: platform.agents
        ? {
            // 「効果を測る」の作業は、A も B も、始めたときのコミットから始める（比較検証の実行も、同じ）
            run: (job, onLine) => {
              const now = find(conv.id)
              const base = compareBase(now, job.runId) ?? now?.runs.find((r) => r.id === job.runId)?.bench?.base
              return platform.agents!.run(conv.id, base ? { ...job, base } : job, onLine)
            },
            stop: (id) => platform.agents!.stop(id),
            ...(platform.agents.retest ? { retest: (runId: string, key: string) => platform.agents!.retest!(conv.id, runId, key) } : {}),
          }
        : undefined,
      // 0.6.35：人が、作業者の会話を、アプリの中のターミナルで引き継ぐ（PC のアプリだけ）
      ...(platform.play?.workspace?.handover
        ? { handover: (taskKey: string, kind: AgentKind, sessionId?: string) => platform.play!.workspace!.handover!(conv.id, runId, taskKey, kind, sessionId) }
        : {}),
      // 仕上げ：全部の作業を、合わせるための作業用のコピーで合わせて、テストを動かす（ユーザーのブランチには、触らない）
      integration: platform.agents?.integration
        ? (() => {
            const integ = platform.agents!.integration!
            return {
              build: (runId: string, taskIds: string[], files: PlaceFile[]) => integ.build(conv.id, runId, taskIds, files),
              check: (runId: string) => integ.check(conv.id, runId),
              prepareFix: (runId: string, fixId: string, taskId: string) => integ.prepareFix(conv.id, runId, fixId, taskId),
              mergeFix: (runId: string, fixId: string) => integ.mergeFix(conv.id, runId, fixId),
            }
          })()
        : undefined,
      tools: toolHost(conv.id),
      // 0.6.15：言葉で開く道具を、契約の CLI の席（中継）とエージェント（中継）にも渡す会話（作業場所があって、この PC で開けるとき）
      ...(openable(conv) ? { openConv: { convId: conv.id, note: OPEN_TOOLS_NOTE } } : {}),
      // 記憶：この会話に添えると決めたものを、指示のうしろに足す（会話のあいだ、変えない）
      // 0.6.65：決まった時間の実行では、報告の前に、終わっていないものを確かめるよう、どの席にも頼む
      // 0.6.65：「いま伝える」で前の返事を止めて送った回は、前の依頼の残りも続けるよう頼む
      systemNote: [
        conv.memoryOff ? '' : memoryNote(conv.memory ?? []),
        conv.runs.find((r) => r.id === runId)?.scheduled ? prompts.SCHEDULED_NOTE : '',
        conv.runs.find((r) => r.id === runId)?.steered ? prompts.STEER_NOTE : '',
      ]
        .filter((x) => x?.trim())
        .join('\n\n') || undefined,
      // 0.6.14：時間と回数の上限は、会話の値（無ければ設定）。無制限は Infinity
      agentLimits: {
        timeLimitSec: effectiveLimit(conv, state.settings, 'agentTimeLimitMin') * 60,
        maxTurns: effectiveLimit(conv, state.settings, 'agentMaxTurns'),
        concurrency: state.settings.agentMaxParallel,
      },
      // 契約で動く席は、ドルの予算の代わりに、呼び出しの回数と時間で止める
      cliLimits: { maxCalls: effectiveLimit(conv, state.settings, 'cliMaxCalls'), maxMinutes: effectiveLimit(conv, state.settings, 'cliMaxMinutes') },
      toolLimits: { seatCalls: effectiveLimit(conv, state.settings, 'seatToolCalls'), browserCalls: effectiveLimit(conv, state.settings, 'browserToolCalls') },
      // 「別の会社のレビュー」を、作業ごとに自動で選ぶときの候補（登録してあるキーとモデルから、会社ごとに1つ）
      // 席が全部、契約の席とエージェントなら、ログインしてある CLI を先に選ぶ（契約だけで動かしている会話で、API の料金をかけない）
      // 0.5.4：候補は、利用者が選んだものだけ（この会話の席のモデルと、ログインしてある CLI）。アプリは、モデルを決め打ちにしない
      reviewers: reviewerChoices(conv.seats, catalogContext(state.models, state.keys), { preferCli: conv.seats.every((s) => s.providerId === 'cli' || isAgentSeat(s)) }),
      // 部下の名刺の材料（会社・モデル・使える道具）
      seatTools: (seat) => seatToolInfo(conv.id, seat),
      // 0.6.13（C・ISSUES 325）：計画で、作業ごとに選べる画像のモデル（キーを登録してあるもの）
      imageChoices: () => ({ choices: imageChoices(state.catalog, state.settings, (id) => !state.keys.locked && state.keys.ready[id] === true), chosen: !!state.settings.imageModel }),
      // 作業の成果物の画像を、確認・レビュー・後の作業に渡せる形（縮小した写しの添付）にする
      taskImages: (request) => taskImages(conv.id, request),
      // 0.6.10（A）：API キーのチャットの席の置き場（内蔵ブラウザで上げる・落とすのは、ここだけ）
      ...(platform.agents?.seatFiles ? { seatFiles: seatFileHooks(conv.id, runId, platform.agents.seatFiles) } : {}),
      // 0.5.5「動かして確かめる」：確認の前に、作業用のコピーを 127.0.0.1 で動かす（窓は開かない）。デスクトップ版だけ
      ...(platform.play?.check ? { playCheck: playCheckHooks(conv.id, runId, platform.play.check) } : {}),
      // 0.5.6：API キーの席も、動かして確かめる（ブラウザの道具は、Rust 側の中継を通す）
      ...(platform.play?.check?.tools ? { checkTools: { ...platform.play.check.tools, ...(platform.images?.thumbnail ? { shrink: shrinkShot } : {}) } } : {}),
      signal,
      events: {
        onEntryStart: (entry) => updateConv(conv.id, (c) => ({ ...c, entries: [...c.entries, entry] })),
        onEntryDelta: (entryId, delta) => appendDelta(conv.id, entryId, delta),
        onEntryEnd: (entry) => {
          // 0.6.15：言葉で開いた1行（コアが足したもの）は、エンジンの記録に無いので、残す
          updateConv(conv.id, (c) => ({ ...c, entries: c.entries.map((e) => (e.id === entry.id ? { ...entry, ...(e.openNotes && !entry.openNotes ? { openNotes: e.openNotes } : {}) } : e)) }))
          // 0.6.18（ISSUES 348）：書き終えた返事の言い分を、本当の様子で確かめる（食い違えば1行。AI には、次のやり取りの履歴で返る）
          if (entry.seatId !== null && entry.status === 'done') void checkEntryClaims(conv.id, entry.id).catch(() => undefined)
          // 0.6.14：費用が大きく増えたら、知らせる（予算が無制限のときだけ）
          watchRun(conv.id, runId)
        },
        // 生成の途中で、道具の記録が変わった（呼んだ・承認待ちになった・終わった）
        onEntryUpdate: (entry) => updateConv(conv.id, (c) => ({ ...c, entries: c.entries.map((e) => (e.id === entry.id ? { ...entry, ...(e.openNotes && !entry.openNotes ? { openNotes: e.openNotes } : {}) } : e)) })),
      },
    }
  }

  /** 席の道具と機能（部下の名刺に載せる）。席の設定（使える道具・Web 検索）と、いま使えるもの（キー・MCP のつながり）から作る */
  /** 名刺の材料に、データの送り先を足す */
  function seatToolInfo(convId: string, seat: Seat): SeatToolInfo {
    const info = seatToolInfoBase(convId, seat)
    const tool = cliKindOf(seat) ?? agentKindOf(seat)
    const destination = seatDestination(seat.providerId, vendorOfSeat(seat), tool)
    return destination ? { ...info, destination } : info
  }

  function seatToolInfoBase(convId: string, seat: Seat): SeatToolInfo {
    // 契約で動く席：会社は、使うモデルの会社。道具は持たない（読むだけの CLI。Web 検索だけは、CLI の自前の検索を使える）
    const cliKind = cliKindOf(seat)
    if (cliKind) {
      const model = cliModelOf(seat)
      return {
        vendor: VENDOR_NAME[vendorOfSeat(seat) ?? ''] ?? AGENT_LABEL[cliKind],
        // 0.6.23：Gemini CLI の席は、Google のログインで動き、規約違反のおそれがある（名刺にも出す）。0.6.30：Antigravity CLI は「契約で動く」
        model: `${AGENT_LABEL[cliKind]}${model ? `（${model}）` : ''}・${cliKind === 'gemini' ? 'Google のログインで動く（規約違反のおそれ）' : cliKind === 'kiro' ? OPT_IN_CLI_NOTE[cliKind] : '契約で動く'}`,
        web: !!seat.webSearch && cliKind !== 'cursor' && cliKind !== 'antigravity' && cliKind !== 'grok' && cliKind !== 'muse' && cliKind !== 'copilot' && cliKind !== 'kiro',
      }
    }
    const kind = agentKindOf(seat)
    const meta = providerMeta(seat.providerId)
    const vendor = kind ? VENDOR_NAME[agentVendor(kind, agentModelOf(seat))] ?? AGENT_LABEL[kind] : (meta?.label.replace(/（.*?）/g, '') ?? seat.providerId)
    if (kind) {
      // Antigravity CLI の画像は、Google のキーで作る。どのモデルかを知らせないので、カタログの Google の画像のモデルで、いちばん高い額を目安にする（多めに見る）
      const google = imageModelsOf(state.catalog).filter((m) => m.providerId === 'google')
      const price = kind === 'antigravity' && google.length > 0 ? Math.max(...google.flatMap((m) => Object.values(m.qualities).map((q) => q?.price ?? 0))) : undefined
      const model = agentModelOf(seat)
      // 承認があれば使えるもの：作業場所が「いつも断る」でなければ、ネットと、渡せる MCP（つながっていて、使う道具があるもの）
      const policy = find(convId)?.workspace?.netPolicy ?? 'plan'
      const readyServers = mcpServers.filter((s) => s.enabled && s.status === 'ready' && s.tools.some((t) => t.enabled && !t.changed))
      // 0.6.4（C）：エンジン（Blender・Godot）の MCP は、ふつうの MCP としては見せない（engine:blender・engine:godot として、人が作業ごとに許す）
      const ready = readyServers.filter((s) => !serverEngine(s.target)).map((s) => s.name)
      const engines: Record<string, string[]> = {}
      for (const s of readyServers) {
        const engine = serverEngine(s.target)
        if (engine) engines[engine] = [...(engines[engine] ?? []), s.name]
      }
      // 0.6.0：作業者が読む、自分の MCP（作業場所の設定を読ませるとき。承認の画面で外せる）
      const own = find(convId)?.workspace?.projectConfig === false ? [] : kind === 'claude' || kind === 'codex' ? (ownMcpOf.get(convId)?.[kind] ?? []) : []
      const access =
        policy === 'never'
          ? undefined
          : {
              network: true,
              mcp: AGENT_MCP_RELAY[kind] ? ready : [],
              ...(AGENT_ACCESS_CAUTION[kind] ? { caution: AGENT_ACCESS_CAUTION[kind] } : {}),
              ...(own.length > 0 ? { own } : {}),
              // 0.6.0（B）：内蔵ブラウザ（設定で使えるようにしてあって、中継の MCP を渡せる CLI だけ）
              ...(state.settings.builtinBrowser && AGENT_MCP_RELAY[kind] ? { browser: true } : {}),
              ...(AGENT_MCP_RELAY[kind] && Object.keys(engines).length > 0 ? { engines } : {}),
              // 0.6.9（A）：アプリの生成の道具（画像・3D・音楽・動画）を、中継で渡せる CLI に（キーを登録したものだけ）
              ...(AGENT_MCP_RELAY[kind] && platform.gen && !state.keys.locked ? agentGen() : {}),
            }
      return { vendor, model: model ? `${AGENT_LABEL[kind]}（${model}）` : AGENT_LABEL[kind], ...(price !== undefined ? { imagePriceUsd: price } : {}), ...(access ? { access } : {}) }
    }
    const groups = new Set(toolHost(convId)?.toolsFor(seat).map((s) => s.group) ?? [])
    // 0.6.9（C）：API キーのチャットの席が、ふだんの作業で内蔵ブラウザを使える（設定で使えるようにしてあって、道具の結果の画像を読めるモデルだけ）
    const browser =
      !!state.settings.builtinBrowser &&
      !!platform.play?.check?.tools?.seatOpen &&
      !!toolImageMode(seat.providerId, seat.modelId) &&
      attachmentProblem(seat, { kind: 'image', mime: 'image/png' }, state.models) === null
    const image = groups.has('image') ? currentImageModel(state.catalog, state.settings, (id) => state.keys.ready[id] === true) : undefined
    const conv = find(convId)
    const mcp = [...groups].filter((g) => g.startsWith('mcp:')).map((g) => mcpServers.find((s) => mcpGroup(s.id) === g)?.name ?? g.slice(4))
    const gen: SeatToolInfo['gen'] = {}
    if (platform.gen) {
      for (const kind of GEN_KINDS) {
        if (!groups.has(GEN_GROUP[kind])) continue
        const model = currentGenModel(state.catalog, state.settings, kind, (id) => !state.keys.locked && state.keys.ready[id] === true)
        if (model) gen[kind] = { model: model.label, priceUsd: genPrice(model, model.seconds?.default) }
      }
    }
    return {
      vendor,
      model: modelInfoFor(seat, state.models)?.name ?? seat.modelId,
      ...(image ? { imageModel: image.label, imagePriceUsd: imagePrice(image, state.settings.imageQuality ?? 'low') } : {}),
      ...(Object.keys(gen).length > 0 ? { gen } : {}),
      docs: groups.has('docs'),
      memory: groups.has('memory') && !conv?.memoryOff,
      web: !!seat.webSearch && searchSupport(seat, state.models).ok,
      ...(mcp.length > 0 ? { mcp } : {}),
      ...(browser ? { browser: true } : {}),
      // 0.6.13（B3）：承認の画面で、内蔵ブラウザの見込みをドルでも出す
      ...(modelInfoFor(seat, state.models)?.promptPrice !== undefined ? { inputPriceUsd: modelInfoFor(seat, state.models)!.promptPrice } : {}),
    }
  }

  /** 0.6.9（C）：内蔵ブラウザの写しを縮める（0.6.13（A）：長いほうの辺を 640px までの JPEG。前は 768px） */
  async function shrinkShot(base64: string, mime: string): Promise<{ base64: string; mime: string } | undefined> {
    const url = await platform.images?.thumbnail?.(base64, mime, SEAT_SHOT_SIDE)
    const m = url ? /^data:(image\/[a-z]+);base64,(.+)$/.exec(url) : null
    return m ? { mime: m[1], base64: m[2] } : undefined
  }

  /** 0.6.9（A）：作業者に渡せる、アプリの生成の道具（キーを登録したものだけ。無ければ、何も足さない） */
  function agentGen(): { gen?: AppGen } {
    const gen = relayGen(state.catalog, state.settings, (id) => state.keys.ready[id] === true)
    return Object.keys(gen).length > 0 ? { gen } : {}
  }

  /**
   * 作業の成果物の画像を、渡せる形にする：縮小した写し（長いほうの辺を 768px までの JPEG）を、その会話の添付として保存する。
   * 縮小できない環境では、元の画像（5MB まで）を、そのまま使う
   */
  async function taskImages(convId: string, request: TaskImageRequest): Promise<TaskImage[]> {
    const out: TaskImage[] = []
    const images = platform.images
    const reduced = async (name: string, base64: string, mime: string, fallback?: AttachmentRef): Promise<TaskImage | undefined> => {
      let thumb: string | undefined
      try {
        thumb = await images?.thumbnail?.(base64, mime)
      } catch {
        thumb = undefined
      }
      const small = thumb?.startsWith('data:image/jpeg;base64,') ? thumb.slice('data:image/jpeg;base64,'.length) : undefined
      try {
        if (small && images) return { name, ref: await images.store(convId, `${(name.split(/[\\/]/).pop() ?? 'image').replace(/\.[a-z0-9]+$/i, '')}-review.jpg`, small), thumb }
        if (fallback) return { name, ref: fallback, ...(thumb ? { thumb } : {}) }
        if (images) return { name, ref: await images.store(convId, name, base64), ...(thumb ? { thumb } : {}) }
      } catch {
        return undefined
      }
      return undefined
    }
    for (const id of request.chat ?? []) {
      const image = find(convId)?.images?.find((i) => i.id === id)
      if (!image) continue
      // 曲・3D・動画は、何の絵かを名前に書く（3D は4つの向き、動画は4つの時点を描いた絵。曲は、絵が無い）
      const what = image.media === 'audio' ? t.gen.reviewName.audio(image.seconds) : image.media === 'model' ? t.gen.reviewName.model : image.media === 'video' ? t.gen.reviewName.video(image.seconds) : ''
      const media = image.media ? { media: image.media } : {}
      const plain = { name: what ? `${image.id}（${what}：${image.prompt.slice(0, 30)}）` : image.id, ref: image.file, source: image.file, ...(image.thumb ? { thumb: image.thumb } : {}), ...media }
      // 会話の画像には、もう小さい写しがある。あれば、それを縮小した写しとして使う
      const small = image.thumb?.startsWith('data:image/jpeg;base64,') ? image.thumb.slice('data:image/jpeg;base64,'.length) : undefined
      try {
        if (small && images) out.push({ name: `${image.id}（${what ? `${what}：` : ''}${image.prompt.slice(0, 30)}）`, ref: await images.store(convId, `${image.id}-review.jpg`, small), thumb: image.thumb, source: image.file, ...media })
        else out.push(plain)
      } catch {
        out.push(plain)
      }
    }
    // 動かして確かめたときの画面の写し（Rust 側の記録の場所から読む）
    const check = platform.play?.check
    if (request.shots && check) {
      for (const ref of request.shots.refs.slice(0, 12)) {
        try {
          const file = await check.shot(request.shots.runId, ref)
          const made = await reduced(ref.split('/').pop() ?? ref, file.base64, file.mime)
          if (made) out.push(made)
        } catch {
          // 読めない写しは、飛ばす
        }
      }
    }
    const agent = request.agent
    if (agent && platform.agents?.readImage) {
      for (const path of agent.files.slice(0, 8)) {
        try {
          const file = await platform.agents.readImage(agent.runId, agent.taskKey, path, agent.seat)
          // 0.6.9（B）：3D モデルは、4つの向きから描いた絵にして渡す（描けなければ、飛ばす）
          if (file.mime === 'model/gltf-binary') {
            const sheet = await platform.gen?.modelViews?.(file.base64)
            const jpeg = sheet?.startsWith('data:image/jpeg;base64,') ? sheet.slice('data:image/jpeg;base64,'.length) : undefined
            if (!jpeg || !images) continue
            const name = `${path}（${t.gen.reviewName.model}）`
            out.push({ name, ref: await images.store(convId, `${(path.split(/[\\/]/).pop() ?? 'model').replace(/\.[a-z0-9]+$/i, '')}-views.jpg`, jpeg), thumb: sheet!, media: 'model' })
            continue
          }
          const made = await reduced(path, file.base64, file.mime)
          if (made) out.push(made)
        } catch {
          // 読めない画像（大きすぎる・消えた）は、飛ばす
        }
      }
    }
    return out
  }

  /** 0.6.10（A）：API キーの席の置き場を、エンジンからの頼みにつなぐ（会話の画像は、この会話のものだけ） */
  function seatFileHooks(convId: string, runId: string, put: NonNullable<NonNullable<typeof platform.agents>['seatFiles']>): NonNullable<RunContextOptions['seatFiles']> {
    return {
      put: (taskId, files, prepared) => put(convId, runId, taskId, files, prepared),
      image: async (taskId, imageId) => {
        const image = find(convId)?.images?.find((i) => i.id === imageId)
        if (!image) return undefined
        const [planned] = imagePlaces({ id: image.id }, [image.file.mime])
        const path = planned.startsWith('assets/') ? planned : `assets/${planned}`
        await put(convId, runId, taskId, [{ path, attachment: image.file.id }], false)
        return path
      },
    }
  }

  /** 動かして確かめる：エンジンからの頼みを、デスクトップ版の窓口につなぐ（理由の文字は、そのまま返す） */
  function playCheckHooks(convId: string, runId: string, check: NonNullable<PlayPlatform['check']>): NonNullable<RunContextOptions['playCheck']> {
    return {
      start: async (taskKey) => {
        // 会話の設定で切ってあるときは、始めない（カードに「動かして確かめるを切っています」と出す）。実行の途中で切っても、次の確認から効く
        if (find(convId)?.playCheckOff) return { error: 'check_off' }
        try {
          return await check.start(convId, runId, taskKey)
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) }
        }
      },
      stop: (id) => check.stop(id).catch(() => undefined),
    }
  }

  /** 通信を伴う処理を、停止につないで実行する。想定外の例外は「失敗」にする。 */
  async function withController(convId: string, runId: string, work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const ac = new AbortController()
    controllers.set(convId, ac)
    try {
      await work(ac.signal)
    } catch (err) {
      // すでに終わった実行なら、状態は変えない
      const status = find(convId)?.runs.find((r) => r.id === runId)?.status
      if (status && canTransitionRun(status, 'failed')) setRunStatus(convId, runId, 'failed', { error: errorText(err) })
    } finally {
      if (controllers.get(convId) === ac) controllers.delete(convId)
    }
  }

  /** 命令で届いた添付の控えを、決まった形だけにする（知らない項目は捨てる。多すぎるぶんは切る） */
  function cleanAttachments(input: unknown): AttachmentRef[] {
    if (!Array.isArray(input)) return []
    const out: AttachmentRef[] = []
    for (const a of input as Partial<AttachmentRef>[]) {
      if (typeof a?.id !== 'string' || typeof a.name !== 'string' || typeof a.mime !== 'string') continue
      if (a.kind !== 'text' && a.kind !== 'image' && a.kind !== 'pdf') continue
      out.push({ id: a.id, name: a.name.slice(0, 200), kind: a.kind, mime: a.mime, size: typeof a.size === 'number' && a.size >= 0 ? a.size : 0 })
    }
    return out.slice(0, 10)
  }

  /** 0.6.0：会話ごとの、作業者が読む自分の MCP の名前（計画を作る前に読み直す） */
  const ownMcpOf = new Map<string, OwnMcp>()
  async function refreshOwnMcp(convId: string): Promise<void> {
    const conv = find(convId)
    if (!conv?.workspace || !platform.ownMcp || !conv.seats.some(isAgentSeat) || conv.workspace.projectConfig === false) {
      ownMcpOf.delete(convId)
      return
    }
    const names = await platform.ownMcp(convId).catch(() => undefined)
    const clean = (list: unknown): string[] => (Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string' && n.length > 0 && n.length <= 128).slice(0, 50) : [])
    if (names) ownMcpOf.set(convId, { claude: clean(names.claude), codex: clean(names.codex) })
    else ownMcpOf.delete(convId)
  }

  /** PC の画面で作業場所を選んだ・外したあと、Rust 側の控えを読み直す */
  async function syncWorkspace(convId: string, resume = true): Promise<void> {
    if (!find(convId) || !platform.workspace) return
    let info: { path: string; git: boolean; consent?: string[]; wsl?: string | null; play?: boolean; netPolicy?: string; secrets?: string[]; projectConfig?: boolean } | null = null
    try {
      info = await platform.workspace(convId)
    } catch {
      info = null
    }
    const consent = Array.isArray(info?.consent) ? info.consent.filter((k): k is string => typeof k === 'string') : []
    const wsl = typeof info?.wsl === 'string' && info.wsl ? info.wsl : undefined
    // この作業場所の秘密は、名前だけ（承認の画面に「渡します」と出すため）
    const secrets = Array.isArray(info?.secrets) ? info.secrets.filter((k): k is string => typeof k === 'string') : []
    const workspace = info
      ? {
          path: String(info.path),
          git: info.git === true,
          ...(consent.length > 0 ? { consent } : {}),
          ...(wsl ? { wsl } : {}),
          ...(info.play === true ? { play: true } : {}),
          ...(info.netPolicy === 'always' || info.netPolicy === 'never' ? { netPolicy: info.netPolicy as 'always' | 'never' } : {}),
          ...(secrets.length > 0 ? { secrets } : {}),
          ...(info.projectConfig === false ? { projectConfig: false as const } : {}),
        }
      : undefined
    updateConv(convId, (c) => ({ ...c, workspace }))
    // 同意を待っていたもの（チャットで「開いて」と頼んだもの）は、同意したら、そのまま動かす
    if (workspace?.play && resume) {
      for (const run of find(convId)?.runs ?? []) {
        for (const [key, play] of Object.entries(run.play ?? {})) if (play.status === 'consent') void startPlay(convId, run.id, key)
      }
      if (find(convId)?.wsPlay?.status === 'consent') void startWorkspacePlay(convId)
    }
  }

  /** 送信の準備（一覧の取り直し）をしている会話。その間に届いた、同じ会話への送信は受けない */
  const preparing = new Set<string>()

  /** ユーザーの1回の送信。記録に足し、モードに応じたステップを実行する。 */
  /** 取り込んでいない、前の実行（マネージャー型・並列で、エージェントの作業があったもの） */
  const unintegratedRun = (conv: Conversation): RunRecord | undefined =>
    [...conv.runs].reverse().find((r) => r.integration?.status === 'pending' && !isRunOpen(r.status) && !isRunAwaiting(r.status))

  async function send(
    convId: string,
    text: string,
    attached?: AttachmentRef[],
    compare?: RunRecord['compare'],
    by: Actor | undefined = actor,
    bench?: RunRecord['bench'],
    previous?: 'continue',
    scheduled?: { autoApprove?: boolean; event?: boolean },
    steered?: boolean,
  ): Promise<void> {
    const attachments = cleanAttachments(attached)
    // 添付だけを送るときは、本文を補う（空の発言は、履歴に入らないため）
    const content = text.trim() || (attachments.length > 0 ? t.attach.only : '')
    if (!content || !find(convId) || sendBlocker(find(convId)!, state.keys, state.models) || preparing.has(convId)) return
    // 0.6.42：後回し・片づけた会話で送ったら、ふだんの一覧に戻す
    if (find(convId)!.shelf) shelve(convId, null)
    // 取り込んでいない前の実行があれば、先に「取り込みますか？」と聞く（ISSUES 239。効果を測る・比較検証は、聞かない）
    const waiting = !compare && !bench && previous !== 'continue' && resolveMode(find(convId)!.mode, find(convId)!.seats.length) === 'manager' ? unintegratedRun(find(convId)!) : undefined
    if (waiting && platform.agents) {
      updateConv(convId, (c) => ({ ...c, askIntegrate: { runId: waiting.id, text, ...(attached?.length ? { attachments: attached } : {}) } }))
      return
    }
    const skipped = previous === 'continue' ? unintegratedRun(find(convId)!)?.id : undefined
    const pin = needsMemoryPin(find(convId)!)
    if (pin) {
      preparing.add(convId)
      try {
        // 記憶：最初の送信のときに、関係するものを選んで、この会話に添える
        await pinMemory(convId, content)
      } finally {
        preparing.delete(convId)
      }
    }
    const before = find(convId)
    if (!before || sendBlocker(before, state.keys, state.models)) return

    const runId = newId()
    const userEntry: Entry = {
      id: newId(),
      runId,
      seatId: null,
      // チームでは、だれの発言かが分かるように、その人の名前にする
      speakerName: by?.name ?? t.userName,
      kind: 'message',
      status: 'done',
      content,
      createdAt: Date.now(),
      ...(attachments.length > 0 ? { attachments } : {}),
    }
    const mode = resolveMode(before.mode, before.seats.length)
    // 新しい「並列」：マネージャーは計画を作らない（人が分ける）
    const direct = mode === 'manager' && before.mode.direct === true && !bench
    const run: RunRecord = {
      id: runId,
      mode,
      status: 'running',
      startedAt: Date.now(),
      plannedCalls: countCalls(before.mode, before.seats),
      ...(direct ? { direct: true } : {}),
      ...(compare ? { compare } : {}),
      ...(bench ? { bench } : {}),
      ...(by ? { by } : {}),
      ...(skipped ? { unintegratedPrev: skipped } : {}),
      ...(scheduled?.autoApprove ? { autoApprove: true } : {}),
      ...(scheduled ? { scheduled: true } : {}),
      ...(scheduled?.event ? { trigger: 'event' as const } : {}),
      ...(steered ? { steered: true } : {}),
    }
    updateConv(convId, (c) => ({
      ...c,
      title: c.entries.length === 0 && c.title === t.sidebar.untitled ? content.slice(0, 30) : c.title,
      entries: [...c.entries, userEntry],
      runs: [...c.runs, run],
      // 「効果を測る」の B なら、どの実行かを控える
      ...(compare ? { comparisons: c.comparisons?.map((x) => (x.id === compare.id ? { ...x, b: runId } : x)) } : {}),
    }))

    if (direct) {
      directPlan(convId, runId, content)
      return autoApproveIfAsked(convId, runId)
    }
    if (mode === 'manager') {
      await makePlan(convId, runId)
      return autoApproveIfAsked(convId, runId)
    }
    await withController(convId, runId, async (signal) => {
      const conv = find(convId)!
      const result = await runSteps(buildSteps(conv.mode, conv.seats), contextOptions(conv, runId, signal))
      setRunStatus(convId, runId, result.outcome, { budgetBlock: result.budgetBlock })
    })
  }

  /** 「前の実行を取り込みますか？」に答える */
  async function chooseIntegrate(convId: string, choice: 'integrate' | 'continue' | 'cancel'): Promise<void> {
    const ask = find(convId)?.askIntegrate
    if (!ask) return
    updateConv(convId, (c) => {
      const { askIntegrate: _ask, ...rest } = c
      return rest
    })
    if (choice === 'cancel') return
    if (choice === 'integrate') {
      await integrateRun(convId, ask.runId)
      // 取り込めなかった（ぶつかった・失敗した）ときは、もう一度聞く（取り込まずに続けることもできる）
      if (find(convId)?.runs.find((r) => r.id === ask.runId)?.integration?.status !== 'merged') {
        updateConv(convId, (c) => ({ ...c, askIntegrate: ask }))
        return
      }
      return send(convId, ask.text, ask.attachments)
    }
    return send(convId, ask.text, ask.attachments, undefined, actor, undefined, 'continue')
  }

  // ---- 「まとめる」と、返事1つのやり直し ----

  /** ユーザーの新しい発言なしで、1席に1つだけ答えさせる（前のやり取りの続きとして、新しい実行にする） */
  async function runFollowUp(convId: string, origin: 'summarize' | 'redo', mode: RunRecord['mode'], step: Step): Promise<void> {
    const runId = newId()
    const run: RunRecord = { id: runId, mode, status: 'running', startedAt: Date.now(), plannedCalls: { min: 1, max: 1 }, origin, ...(actor ? { by: actor } : {}) }
    updateConv(convId, (c) => ({ ...c, runs: [...c.runs, run] }))
    await withController(convId, runId, async (signal) => {
      const conv = find(convId)!
      const result = await runSteps([step], contextOptions(conv, runId, signal))
      setRunStatus(convId, runId, result.outcome, { budgetBlock: result.budgetBlock })
    })
  }

  /** 並列で答えさせたあとの「まとめる」。まとめ役の席（無ければ最初の席）が、全員の回答を見比べて整理する */
  async function summarize(convId: string): Promise<void> {
    const conv = find(convId)
    const seat = conv && !sendBlocker(conv, state.keys, state.models) ? summarizeSeat(conv) : undefined
    if (!conv || !seat) return
    await runFollowUp(convId, 'summarize', 'parallel', compareStep(seat.id))
  }

  /** 返事1つだけをやり直す。前の返事は、表示に残すが、あとの呼び出しの履歴には入れない */
  async function redoEntry(convId: string, entryId: string): Promise<void> {
    const conv = find(convId)
    const entry = conv?.entries.find((e) => e.id === entryId)
    if (!conv || !entry?.seatId || sendBlocker(conv, state.keys, state.models) || !canRedo(conv, entry)) return
    const step = redoStep(conv.mode, conv.seats, entry.stepId, entry.seatId)
    const base = conv.runs.find((r) => r.id === entry.runId)
    if (!step || !base) return
    updateConv(convId, (c) => ({ ...c, entries: c.entries.map((e) => (e.id === entryId ? { ...e, superseded: true } : e)) }))
    await runFollowUp(convId, 'redo', base.mode, step)
  }

  // ---- マネージャー型 ----

  const awaitingApproval = (convId: string): RunRecord | undefined =>
    find(convId)?.runs.find((r) => r.status === 'awaiting_approval')

  /** 1. マネージャー席に計画を作らせ、承認待ちにする。 */
  async function makePlan(convId: string, runId: string): Promise<void> {
    await withController(convId, runId, async (signal) => {
      // 名刺に載せる、自分の MCP の名前を読み直す（作業場所の設定を読ませるとき）
      await refreshOwnMcp(convId)
      const conv = find(convId)!
      const ctx = new RunContext(contextOptions(conv, runId, signal))
      // 作業ノートの全体と、前の実行の成果物の名前を、計画の指示に入れる
      const previous = previousDeliverables(conv, runId)
      // 作業場所に今あるファイルの名前（エージェントの席がある会話だけ）。計画を作る席は、作業場所を見られないので、ここで渡す
      const files =
        conv.workspace && platform.workspaceFiles && conv.seats.some(isAgentSeat) ? await platform.workspaceFiles(convId).catch(() => [] as string[]) : []
      // 主なファイルの中身の要点（0.5.6）。名前だけでは、作り（canvas に描いている、など）が分からず、合わない指示になるため
      const excerpts =
        conv.workspace && platform.workspaceExcerpts && conv.seats.some(isAgentSeat) ? await platform.workspaceExcerpts(convId).catch(() => [] as FileExcerpt[]) : []
      const unintegrated = !!conv.runs.find((r) => r.id === runId)?.unintegratedPrev
      const canOpen = openable(conv) && !conv.runs.find((r) => r.id === runId)?.direct
      const result = await planWithManager(ctx, conv.mode, { note: conv.note, previous: previous.map((p) => p.name), files, excerpts, unintegrated, ...(canOpen ? { open: true } : {}) })
      if (result.ok && result.open) {
        // 0.6.15：開く・止めるだけを頼まれた。計画の返事を、人に見せる短い返事にして、実行を終え、開く（1行は、その返事の下に出る）
        const open = result.open
        const reply = open.reply || (open.action === 'stop' ? '止めます。' : open.action === 'rewind' ? '戻します。' : open.action === 'unrewind' ? '戻すのをやめます。' : '開きます。')
        updateConv(convId, (c) => ({ ...c, entries: c.entries.map((e) => (e.id === open.entryId ? { ...e, kind: 'report' as const, content: reply } : e)) }))
        setRunStatus(convId, runId, 'completed', { planError: undefined })
        await openByChat(convId, open.action, open.target, open.entryId, open.file)
      } else if (result.ok) {
        setRunStatus(convId, runId, 'awaiting_approval', {
          plan: result.plan,
          previous: previous.map((p) => p.name),
          planError: undefined,
          plannedCalls: countManagerCalls(result.plan, conv.mode.maxRejects, countCrossReviews(result.plan, conv.mode, conv.seats), true),
        })
      } else {
        setRunStatus(convId, runId, result.outcome, {
          planError: result.error,
          error: result.message,
          budgetBlock: ctx.budgetBlock,
        })
      }
    })
  }

  /** 計画の呼び出し回数の見込み（新しい「並列」は、作業の数だけ） */
  const plannedFor = (conv: Conversation, run: RunRecord, plan: Plan): RunRecord['plannedCalls'] =>
    run.direct ? { min: plan.tasks.length, max: plan.tasks.length } : countManagerCalls(plan, conv.mode.maxRejects, countCrossReviews(plan, conv.mode, conv.seats), true)

  /**
   * 1'. 新しい「並列」：マネージャーに計画を作らせずに、依頼をそのまま1つの作業にして、承認待ちにする。
   * 人が、作業を分けて、作業ごとに席を選ぶ（計画の画面を、そのまま使う）。この会話の添付は、最初の作業に渡す
   */
  function directPlan(convId: string, runId: string, request: string): void {
    const conv = find(convId)
    const run = conv?.runs.find((r) => r.id === runId)
    if (!conv || !run) return
    const ctx = new RunContext(contextOptions(conv, runId, new AbortController().signal))
    const workers = managerSetup(conv.mode, conv.seats)?.workers ?? conv.seats
    const first = workers.find(isAgentSeat) ?? workers[0]
    const attached = conv.entries.filter((e) => e.runId === runId && e.seatId === null).flatMap((e) => e.attachments ?? []).map((a) => a.name)
    const previous = previousDeliverables(conv, runId)
    const plan: Plan = {
      tasks: [{ id: 't1', seatId: first.id, instruction: request, doneCriteria: prompts.SOLO_DONE_CRITERIA, dependsOn: [], ...(attached.length > 0 ? { attachments: attached } : {}) }],
      cards: workers.map((w) => ctx.card(w)),
    }
    setRunStatus(convId, runId, 'awaiting_approval', { plan, previous: previous.map((p) => p.name), planError: undefined, plannedCalls: plannedFor(conv, run, plan) })
  }

  /** 2. 承認待ちの計画を編集する。 */
  function editPlan(convId: string, plan: Plan, base?: number): void {
    const conv = find(convId)
    const run = awaitingApproval(convId)
    if (!conv || !run) return
    // ほかの画面が、先に計画を変えていたら（もとにした版が古い）、この編集は受け付けない。画面は、最新の計画を見せて、知らせる
    if (base !== undefined && base !== (run.planRev ?? 0)) {
      publish({ type: 'conflict', convId, what: 'plan', ...(origin ? { by: origin } : {}) })
      return
    }
    // 名刺（担当の機能の写し）は、計画を作ったときのものを使う（画面から変えさせない）
    const { cards: _ignored, ...edited } = plan
    void _ignored
    updateRun(convId, run.id, (r) => ({
      ...r,
      plan: { ...edited, ...(r.plan?.cards ? { cards: r.plan.cards } : {}), ...(r.plan?.checkers ? { checkers: r.plan.checkers } : {}) },
      planRev: (r.planRev ?? 0) + 1,
      plannedCalls: plannedFor(conv, r, plan),
    }))
  }

  /** 2. 計画を作り直す。 */
  async function regeneratePlan(convId: string): Promise<void> {
    const run = awaitingApproval(convId)
    if (!run) return
    setRunStatus(convId, run.id, 'running', { plan: undefined, effort: { ...run.effort, retries: (run.effort?.retries ?? 0) + 1 } })
    // 新しい「並列」は、最初の形（依頼を1つの作業にしたもの）に戻す
    if (run.direct) return directPlan(convId, run.id, find(convId)?.entries.find((e) => e.runId === run.id && e.seatId === null)?.content ?? '')
    await makePlan(convId, run.id)
  }

  /** 承認待ち・判断待ちの実行を取り消す（残りの作業を始めずに実行を終える）。 */
  function cancelRun(convId: string): void {
    const run = find(convId)?.runs.find((r) => isRunAwaiting(r.status))
    if (run) setRunStatus(convId, run.id, 'stopped')
  }

  /** 2→3. 計画を承認して、作業・確認・最終報告を実行する。auto＝予約の回の自動の承認（人の承認の数に入れない） */
  async function approvePlan(convId: string, auto = false): Promise<void> {
    const conv = find(convId)
    const run = awaitingApproval(convId)
    if (!conv || !run?.plan || planProblem(conv, run.plan)) return
    setRunStatus(convId, run.id, 'running', auto ? { autoApproved: true } : {})
    await execute(convId, run.id, run.plan)
  }

  /**
   * 0.6.64：予約の回で「計画を自動で承認する」なら、計画ができたところで承認する。計画に問題があれば（席が無い など）、人を待つ。
   * 0.6.65：設定の「小さな計画は、承認を待たずに始める」がオンで、計画が小さければ（smallPlan）、人が送った回も承認する。
   * 「効果を測る」・比較検証・新しい「並列」（人が作業を分ける）は、小さくても待つ。
   * 作業は待たずに進める（ほかの会話の予約を、作業が終わるまで止めないため）
   */
  function autoApproveIfAsked(convId: string, runId: string): void {
    const conv = find(convId)
    const run = awaitingApproval(convId)
    if (!conv || run?.id !== runId || !run.plan || planProblem(conv, run.plan)) return
    const small = state.settings.autoApproveSmall === true && !run.compare && !run.bench && !run.direct && smallPlan(conv, run.plan)
    if (!run.autoApprove && !small) return
    void approvePlan(convId, true)
  }

  /** 3〜5. 作業・確認・最終報告。board を渡すと、その状態から再開する。 */
  async function execute(convId: string, runId: string, plan: Plan, board?: TaskState[], followUp?: { taskId: string; kind: 'cross' | 'manager'; diff?: string }): Promise<void> {
    await withController(convId, runId, async (signal) => {
      const conv = find(convId)!
      const request = conv.entries.find((e) => e.runId === runId && e.seatId === null)?.content ?? ''
      const ctx = new RunContext(contextOptions(conv, runId, signal))
      const record = conv.runs.find((r) => r.id === runId)
      // 比較検証の「X が書いて、Y がレビューする」：作業は1つだけ。マネージャー席が、差分のレビューと確認をする。最終報告は、書かない
      const reviewed = record?.bench?.plan === 'fixed' && !record.bench.solo
      // 「効果を測る」の A と、比較検証の「エージェントだけ」は、エージェントだけで実行する（確認・レビュー・最終報告をしない）
      const solo = record?.compare?.arm === 'A' || record?.bench?.solo === true
      // 作業ノートと、前の実行の成果物は、ふつうのマネージャー型の実行でだけ使う（効果を測る・比較検証では、使わない）
      const plain = !solo && !record?.compare && !record?.bench
      let current = plan
      // 0.5.5：作業者が動いているあいだは、PC を眠らせない（設定で切れる。終わる・止める・失敗のどれでも、戻す）
      const awake = state.settings.keepAwake !== false && platform.power ? platform.power : undefined
      if (awake) await awake.hold(runId).catch(() => undefined)
      // 0.6.1：始めたときの人の行（続きから動かしたときは、最初の控えのまま）
      if (plain && !record?.noteHumanStart) updateRun(convId, runId, (r) => ({ ...r, noteHumanStart: humanLines(conv.note) }))
      const result = await executePlan(ctx, {
        plan,
        config: conv.mode,
        request,
        board,
        solo,
        ...(record?.direct ? { direct: true } : {}),
        ...(followUp ? { followUp } : {}),
        ...(reviewed ? { reviewByManager: true, noReport: true } : {}),
        ...(record?.scheduled ? { unattended: true } : {}),
        ...(plain
          ? {
              note: conv.note ?? emptyNote(),
              previous: previousDeliverables(conv, runId).filter((p) => record?.previous?.includes(p.name)),
              // 続きから動かしたとき、この実行でもう書いていれば、書かない（あとから見直す作業は、新しい出来事なので、書く）
              ...(record?.noteWritten && !followUp ? { noteWritten: true } : {}),
            }
          : {}),
        checkpoints: checkpointInbox(runId),
        // 0.6.65：この実行の途中で、人が全体（マネージャー）に伝えたこと（最終報告で、1つずつ、どうしたかを書かせる）
        interjections: () => (find(convId)?.entries ?? []).filter((e) => e.runId === runId && e.talk && e.seatId === null).map((e) => e.content),
        // 直す作業の指示を書くときに、計画と同じく、ファイルの中身（頭の部分）を渡す（ISSUES 238）
        ...(conv.workspace && platform.workspaceExcerpts ? { excerpts: () => platform.workspaceExcerpts!(convId) } : {}),
        ...(conv.workspace && conv.workspace.projectConfig !== false ? { projectConfig: true } : {}),
        onBoard: (b) => {
          updateRun(convId, runId, (r) => ({ ...r, board: b }))
          keepDeliverables(convId, runId, current, b)
          // 0.6.14：同じ条件で不合格が続いたら、知らせる（止めない）
          watchRun(convId, runId)
        },
        onPlan: (p) => {
          current = p
          updateRun(convId, runId, (r) => ({ ...r, plan: p, planRev: (r.planRev ?? 0) + 1 }))
        },
        onFinishing: (f) => updateRun(convId, runId, (r) => ({ ...r, finishing: f })),
        // マネージャーが書き直したノート。人が直した行の控えは、そのまま持ち越す
        // ノートと「この実行で書いた」の印は、1回の更新で一緒に残す（間で止まっても、2回書かない）
        // 0.6.1：この実行で変えた行を控える（捨てたら、元に戻すため。ISSUES 241）
        onNote: (note) =>
          updateConv(convId, (c) => ({
            ...c,
            note: { ...note, ...(c.note?.inRepo ? { inRepo: true } : {}) },
            runs: c.runs.map((r) => (r.id === runId ? { ...r, noteWritten: true, noteDelta: noteDelta(c.note, note, r.noteDelta) } : r)),
          })),
      }).finally(() => (awake ? awake.release(runId).catch(() => undefined) : undefined))
      // 0.6.65：実行が終わるまでに、エンジンが受け取らなかった話しかけ（終わりぎわに届いたもの）を、捨てずに取っておく
      const leftover = inboxes.get(runId)?.queue.splice(0) ?? []
      inboxes.delete(runId)
      // 確認不能のタスクか、止めて見る作業が残ったら、ユーザーの判断を待つ
      const status = result.outcome === 'needs_decision' ? 'awaiting_decision' : result.outcome
      setRunStatus(convId, runId, status, { board: result.board, budgetBlock: ctx.budgetBlock, ...(result.plan ? { plan: result.plan } : {}), ...(result.finishing ? { finishing: result.finishing } : {}) })
      keepLeftover(convId, runId, leftover)
      // 0.6.65：最終報告に、終わっていない作業の全部が書かれたかを、アプリが確かめる。抜けていれば、報告の終わりに足す
      if (result.unfinished?.length) appendUnfinished(convId, runId, result.unfinished)
      // 0.6.0（A）：実行の途中で渡せなかった話しかけを、終わってから渡す（この実行の片付けが済んでから）
      if (status === 'completed') setTimeout(() => void flushHeld(convId), 0)
    })
  }

  /**
   * 0.6.65：実行の終わりぎわに届いて、エンジンが受け取らなかった話しかけを、捨てない。
   * 足す作業は、実行のあとで送る依頼に入れる（新しい依頼として動く）。作業者への話しかけは、まだ聞いていないものとして残す（あとで、直しとして渡す）
   */
  function keepLeftover(convId: string, runId: string, leftover: CheckpointDecision[]): void {
    for (const d of leftover) {
      if (d.action === 'add') queueAdd(convId, d.text)
      else if (d.action === 'message' && !d.delivered) {
        const text = d.text.slice(0, 4000)
        updateRun(convId, runId, (r) => ({ ...r, board: r.board?.map((s) => (s.taskId === d.taskId ? { ...s, direct: [...(s.direct ?? []), text].slice(-20), unheard: [...(s.unheard ?? []), text].slice(-20) } : s)) }))
      }
    }
  }

  /** 0.6.65：最終報告に書かれていない、終わっていない作業を、報告の終わりに足す（報告を書いた AI が省いても、抜けないように） */
  function appendUnfinished(convId: string, runId: string, unfinished: UnfinishedTask[]): void {
    const report = [...(find(convId)?.entries ?? [])].reverse().find((e) => e.runId === runId && e.kind === 'report' && e.status === 'done')
    if (!report) return
    const missing = missingFromReport(report.content, unfinished)
    if (missing.length === 0) return
    const lines = missing.map((u) => t.finishing.leftItem(u.taskId, t.board.status[u.status] ?? u.status, u.reason))
    const added = `\n\n${t.finishing.leftTitle}\n${lines.join('\n')}`
    updateConv(convId, (c) => ({ ...c, entries: c.entries.map((e) => (e.id === report.id ? { ...e, content: e.content + added } : e)) }))
  }

  // ---- 新しい「並列」：終わった作業を、あとから見直す ----

  /**
   * 終わった作業を、あとから「別の会社にレビューしてもらう」（指摘を出すだけ）か、「マネージャーに任せる」（確認して、不合格なら差し戻す）。
   * 取り込む前の、終わった実行だけ。その作業だけを、もう一度動かす（ほかの作業は、そのまま）
   */
  async function reviewLater(convId: string, runId: string, taskId: string, kind: 'cross' | 'manager'): Promise<void> {
    const conv = find(convId)
    const run = conv?.runs.find((r) => r.id === runId)
    if (!conv || !run?.direct || run.status !== 'completed' || !run.plan || !run.board || (kind !== 'cross' && kind !== 'manager')) return
    if (run.integration && run.integration.status !== 'pending') return
    if (settling.has(runId) || controllers.has(convId) || conv.runs.some((r) => isRunOpen(r.status))) return
    const state = run.board.find((s) => s.taskId === taskId)
    if (!state || state.status !== 'done' || (kind === 'cross' && !state.agent)) return
    let diff: string | undefined
    if (state.agent?.key && platform.agents) {
      try {
        diff = await platform.agents.view(runId, state.agent.key, 'diff')
      } catch {
        diff = undefined
      }
    }
    // 待っているあいだに、ほかの操作が始まっていたら、やめる
    const now = find(convId)?.runs.find((r) => r.id === runId)
    if (!now || now.status !== 'completed' || controllers.has(convId)) return
    const board = (now.board ?? run.board).map((s) => (s.taskId === taskId ? { ...s, status: 'reviewing' as const, error: undefined } : s))
    setRunStatus(convId, runId, 'running', { board })
    await execute(convId, runId, now.plan ?? run.plan, board, { taskId, kind, ...(diff ? { diff } : {}) })
  }

  // ---- 止めて見るところ ----

  /** 実行ごとの、止めて見たところでの判断の窓口（実行の途中に届いた判断を、エンジンに渡す） */
  const inboxes = new Map<string, { queue: CheckpointDecision[]; wake: (() => void)[] }>()
  function checkpointInbox(runId: string): CheckpointInbox {
    const box = inboxes.get(runId) ?? { queue: [], wake: [] }
    inboxes.set(runId, box)
    return {
      take: () => box.queue.splice(0),
      next: () => new Promise<void>((resolve) => box.wake.push(resolve)),
    }
  }

  /** 止めて見る作業への、人の判断。実行の途中なら、窓口に入れる。判断待ちなら、ボードに当てて、ほかに待ちが無ければ再開する */
  async function decideCheckpoint(convId: string, command: { taskId: string; action: string; notes?: unknown; tasks?: unknown }): Promise<void> {
    const conv = find(convId)
    const run = conv?.runs.find(
      (r) => (r.status === 'running' || r.status === 'awaiting_decision') && r.board?.some((s) => s.taskId === command.taskId && (s.checkpoint === 'waiting' || (r.status === 'running' && !!s.secretsAsk))),
    )
    if (!conv || !run?.plan || !run.board || typeof command.taskId !== 'string') return
    const decision = checkpointDecision(command)
    if (!decision) return
    // 書き換わった台本を、人が確かめた：いまの中身を OK として覚えてから、エンジンに伝える（エンジンが、秘密を渡してテストをやり直す）
    if (decision.action === 'secrets_ok' || decision.action === 'secrets_skip') {
      const target = run.board.find((s) => s.taskId === command.taskId)
      if (run.status !== 'running' || !target?.secretsAsk) return
      if (decision.action === 'secrets_ok') {
        const key = target.agent?.key
        if (!key || !platform.agents?.approveSecrets) return
        try {
          await platform.agents.approveSecrets(convId, run.id, key)
        } catch {
          return
        }
      }
    }
    if (run.status === 'running') {
      const box = inboxes.get(run.id)
      if (!box) return
      // ほかの作業が動いている間の判断も、人の判断で先へ進めた回数に数える（差し戻しは、作業ボードの humanRejects に数える）
      if (decision.action !== 'redo') updateRun(convId, run.id, (r) => ({ ...r, effort: { ...r.effort, approvals: (r.effort?.approvals ?? 0) + 1 } }))
      box.queue.push(decision)
      for (const wake of box.wake.splice(0)) wake()
      return
    }
    const applied = applyCheckpoint(run.plan, run.board, decision)
    updateRun(convId, run.id, (r) => ({ ...r, board: applied.board, plan: applied.plan, planRev: (r.planRev ?? 0) + (applied.plan !== run.plan ? 1 : 0) }))
    if (hasUnverified(applied.board) || hasCheckpoint(applied.board)) return
    setRunStatus(convId, run.id, 'running')
    await execute(convId, run.id, applied.plan, applied.board)
  }

  /** 届いた判断を、決まった形だけにする */
  function checkpointDecision(command: { taskId: string; action: string; notes?: unknown; tasks?: unknown }): CheckpointDecision | null {
    const taskId = command.taskId.slice(0, 200)
    if (command.action === 'continue') return { taskId, action: 'continue' }
    if (command.action === 'grant') return { taskId, action: 'grant' }
    if (command.action === 'deny') return { taskId, action: 'deny' }
    if (command.action === 'secrets_ok') return { taskId, action: 'secrets_ok' }
    if (command.action === 'secrets_skip') return { taskId, action: 'secrets_skip' }
    if (command.action === 'redo') return { taskId, action: 'redo', notes: typeof command.notes === 'string' ? command.notes.slice(0, 4000) : '' }
    if (command.action !== 'replan' || !Array.isArray(command.tasks)) return null
    const tasks = command.tasks
      .slice(0, 50)
      .filter((t): t is { id: string; instruction?: unknown; doneCriteria?: unknown } => !!t && typeof t === 'object' && typeof (t as { id?: unknown }).id === 'string')
      .map((t) => ({
        id: t.id.slice(0, 200),
        ...(typeof t.instruction === 'string' ? { instruction: t.instruction } : {}),
        ...(typeof t.doneCriteria === 'string' ? { doneCriteria: t.doneCriteria } : {}),
      }))
    return { taskId, action: 'replan', tasks }
  }

  // ---- 作業ノート ----

  /** 人が、ノートの1つの欄を直す（人の行は、マネージャーが書き直しても、残る） */
  function editNote(convId: string, section: NoteSection, text: string): void {
    if (!(['decisions', 'progress', 'artifacts'] as const).includes(section) || typeof text !== 'string') return
    updateConv(convId, (c) => ({ ...c, note: humanEdit(c.note ?? emptyNote(), section, text.slice(0, NOTE_LIMIT * 2)) }))
  }

  /**
   * 前の実行の成果物（この会話の、前のマネージャー型の実行で、完了した作業）。新しいものから、多くても 20 個。
   * 名前は「r<何回目の実行か>-<作業の id>」。計画が、名前で選んで、作業者に参考として渡す
   */
  function previousDeliverables(conv: Conversation, runId: string): { name: string; deliverable: string }[] {
    const runs = conv.runs.filter((r) => r.id !== runId && r.plan && r.board && !r.compare && !r.bench)
    const out: { name: string; deliverable: string }[] = []
    runs.forEach((r, i) => {
      for (const s of r.board ?? []) {
        if (s.status !== 'done' || !s.deliverable) continue
        const files = s.agent?.files.length ? `\n（変えたファイル：${s.agent.files.slice(0, 30).join('、')}${r.integration?.status === 'merged' ? '。取り込み済み' : ''}）` : ''
        const placed = s.placed?.length ? `\n（置いた画像：${s.placed.join('、')}）` : ''
        out.push({ name: `r${i + 1}-${s.taskId}`.slice(0, 80), deliverable: `${s.deliverable.slice(0, 4000)}${files}${placed}` })
      }
    })
    return out.slice(-20)
  }

  /** 確認不能のタスクを、採用するか、やり直すか。全部に答えたら実行を再開する。 */
  async function decideTask(convId: string, taskId: string, decision: UnverifiedDecision): Promise<void> {
    const run = find(convId)?.runs.find((r) => r.status === 'awaiting_decision')
    if (!run?.plan || !run.board) return
    const board = decideUnverified(run.board, taskId, decision)
    updateRun(convId, run.id, (r) => ({ ...r, board, ...(decision === 'redo' ? { effort: { ...r.effort, retries: (r.effort?.retries ?? 0) + 1 } } : {}) }))
    if (hasUnverified(board) || hasCheckpoint(board)) return
    setRunStatus(convId, run.id, 'running')
    await execute(convId, run.id, run.plan, board)
  }

  // ---- 効果を測る ----

  /**
   * 同じ依頼を、2通りで実行する。
   * A：エージェント1つだけ（計画も、確認も、レビューも無い）。B：いまの席とモード（マネージャー＋エージェント＋別の会社のレビュー）。
   * A が終わってから、B を始める（B は、ふつうのマネージャー型と同じで、計画の承認を待つ）。予算の上限は、それぞれに効く。
   */
  async function startCompare(convId: string, text: string): Promise<void> {
    const content = typeof text === 'string' ? text.trim() : ''
    const by = actor
    const conv = find(convId)
    const agent = conv?.seats.find(isAgentSeat)
    if (!conv || !content || !agent || sendBlocker(conv, state.keys, state.models) || preparing.has(convId)) return
    const id = newId()
    const runId = newId()
    // 作業場所の、いまのコミットを控える。A も B も、ここから始める
    let base: string | undefined
    try {
      const head = (await platform.workspace?.(convId))?.head
      if (typeof head === 'string' && /^[0-9a-f]{40,64}$/i.test(head)) base = head
    } catch {
      base = undefined
    }
    if (!find(convId) || preparing.has(convId)) return
    const plan: Plan = { tasks: [{ id: 'a1', seatId: agent.id, instruction: content, doneCriteria: prompts.SOLO_DONE_CRITERIA, dependsOn: [] }] }
    const userEntry: Entry = { id: newId(), runId, seatId: null, speakerName: by?.name ?? t.userName, kind: 'message', status: 'done', content, createdAt: Date.now() }
    const run: RunRecord = { id: runId, mode: 'manager', status: 'running', startedAt: Date.now(), plannedCalls: { min: 1, max: 1 }, plan, board: initialBoard(plan), compare: { id, arm: 'A' }, ...(by ? { by } : {}) }
    updateConv(convId, (c) => ({
      ...c,
      title: c.entries.length === 0 && c.title === t.sidebar.untitled ? content.slice(0, 30) : c.title,
      entries: [...c.entries, userEntry],
      runs: [...c.runs, run],
      comparisons: [...(c.comparisons ?? []), { id, request: content, a: runId, ...(base ? { base } : {}) }],
    }))
    await execute(convId, runId, plan)
    // A を止めたときは、B を始めない
    const finished = find(convId)?.runs.find((r) => r.id === runId)
    if (finished && finished.status !== 'stopped') await send(convId, content, undefined, { id, arm: 'B' }, by)
  }

  // ---- 比較検証（ベンチマーク）の、1回ぶんの実行 ----

  /**
   * 「効果を測る」を、組み合わせごとに1回ずつ動かせる形にしたもの。まとめて回す仕組み（src/bench）が、画面なしで送る。
   * - fixed・solo：エージェントの席に、依頼をそのまま渡す。確認もレビューも無い（席は、エージェント1つだけでよい）
   * - fixed・solo でない：作業は同じ1つ。マネージャー席が、差分のレビュー（指摘）と確認（合否・差し戻し）をする
   * - manager：ふつうのマネージャー型（計画 → 承認 → 作業 → レビュー → 確認 → 最終報告）
   * どれも、作業は、始めたときのコミットから始める。成果は、取り込まない（取り込むコマンドは、別にあり、ここからは送らない）
   */
  async function startBench(convId: string, text: string, kind: 'fixed' | 'manager', solo: boolean): Promise<void> {
    const content = typeof text === 'string' ? text.trim() : ''
    const by = actor
    const conv = find(convId)
    const agent = conv?.seats.find(isAgentSeat)
    if (!conv || !content || !agent || (kind !== 'fixed' && kind !== 'manager') || typeof solo !== 'boolean' || (solo && kind !== 'fixed') || preparing.has(convId)) return
    // エージェントだけの実行では、マネージャー席が要らない。確かめるのは、実行中でないことと、エージェントを動かせること（作業場所・登録・同意）
    const blocked = solo ? !!openRun(conv) || !!agentSeatBlocker(conv, [agent], state.models) : !!sendBlocker(conv, state.keys, state.models)
    if (blocked || (kind === 'manager' && resolveMode(conv.mode, conv.seats.length) !== 'manager')) return
    // 作業場所の、いまのコミットを控える。どの組み合わせも、ここから始める
    let base: string | undefined
    try {
      const head = (await platform.workspace?.(convId))?.head
      if (typeof head === 'string' && /^[0-9a-f]{40,64}$/i.test(head)) base = head
    } catch {
      base = undefined
    }
    const fresh = find(convId)
    if (!fresh || preparing.has(convId) || openRun(fresh)) return
    const bench: NonNullable<RunRecord['bench']> = { plan: kind, solo, ...(base ? { base } : {}) }
    if (kind === 'manager') return send(convId, content, undefined, undefined, by, bench)
    const plan: Plan = { tasks: [{ id: 'a1', seatId: agent.id, instruction: content, doneCriteria: prompts.SOLO_DONE_CRITERIA, dependsOn: [] }] }
    // 確認をする実行では、計画が、いまの席で実行できる形か（エージェントが、作業者になれるか）を確かめる
    if (!solo && planProblem(fresh, plan)) return
    const runId = newId()
    const userEntry: Entry = { id: newId(), runId, seatId: null, speakerName: by?.name ?? t.userName, kind: 'message', status: 'done', content, createdAt: Date.now() }
    const plannedCalls = solo ? { min: 1, max: 1 } : countManagerCalls(plan, fresh.mode.maxRejects, 1)
    const run: RunRecord = { id: runId, mode: 'manager', status: 'running', startedAt: Date.now(), plannedCalls, plan, board: initialBoard(plan), bench, ...(by ? { by } : {}) }
    updateConv(convId, (c) => ({
      ...c,
      title: c.entries.length === 0 && c.title === t.sidebar.untitled ? content.slice(0, 30) : c.title,
      entries: [...c.entries, userEntry],
      runs: [...c.runs, run],
    }))
    await execute(convId, runId, plan)
  }

  // ---- 中断からの復帰 ----

  const interruptedRun = (convId: string): RunRecord | undefined => find(convId)?.runs.find((r) => r.status === 'interrupted')

  /** 中断した作業を、続きから進めるか・ブランチのまま残すか・捨てるか。「残す」「捨てる」は、その場で作業用のコピーを片付ける */
  async function recoverInterrupted(convId: string, taskId: string, choice: RecoveryChoice): Promise<void> {
    const run = interruptedRun(convId)
    const task = run?.board?.find((s) => s.taskId === taskId)
    if (!run?.board || task?.status !== 'interrupted' || !['continue', 'keep', 'discard'].includes(choice)) return
    const board = recoverTask(run.board, taskId, choice)
    updateRun(convId, run.id, (r) => ({ ...r, board, ...(choice === 'continue' ? { effort: { ...r.effort, retries: (r.effort?.retries ?? 0) + 1 } } : {}) }))
    if (choice !== 'continue' && task.agent) {
      await platform.agents?.cleanupTask(convId, run.id, task.agent.key, choice === 'discard').catch(() => undefined)
    }
  }

  /** 中断した実行を再開する。中断した作業の扱いを、全部選んだあとにだけ、始められる */
  async function resumeRun(convId: string): Promise<void> {
    const conv = find(convId)
    const run = interruptedRun(convId)
    if (!conv || !run?.plan || !run.board || hasPendingRecovery(run.board)) return
    setRunStatus(convId, run.id, 'running')
    await execute(convId, run.id, run.plan, run.board)
  }

  // ---- エージェントの成果の扱い（取り込む・ブランチのまま残す・捨てる） ----

  /** 片付けや取り込みの最中の実行（同じ操作を、二重に始めない） */
  const settling = new Set<string>()

  const pendingRun = (convId: string, runId: string): RunRecord | undefined => {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    return (run?.integration?.status === 'pending' || run?.integration?.status === 'pr') && !isRunOpen(run.status) && !settling.has(runId) && platform.agents ? run : undefined
  }

  /** 0.6.5（ISSUES 270）：ブランチのまま残した実行（あとから取り込める） */
  const keptRun = (convId: string, runId: string): RunRecord | undefined => {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    return run?.integration?.status === 'kept' && !settling.has(runId) && platform.agents ? run : undefined
  }

  const setIntegration = (convId: string, runId: string, status: IntegrationStatus, patch: Partial<Integration> = {}): void =>
    updateRun(convId, runId, (r) =>
      r.integration && canTransitionIntegration(r.integration.status, status) ? { ...r, integration: { ...r.integration, problem: undefined, ...patch, status } } : r,
    )

  /**
   * 「取り込む」：確認まで終わった作業を、ユーザーのいまのブランチに取り込む。取り込めなければ、理由を見せて、決める前に戻る。
   * 0.6.13：auto は、合格したので、アプリが自動で取り込むとき（取り消せるように、取り込みのコミットの範囲を控える。送る・PR にするは、しない）
   */
  async function integrateRun(convId: string, runId: string, auto = false): Promise<void> {
    const run = auto ? pendingRun(convId, runId) : (pendingRun(convId, runId) ?? keptRun(convId, runId))
    // 仕上げで合わせ終えていれば、合わせた結果（integ）を1回で取り込む。合わせられなかったときは、いままでどおり作業ごとに
    const keys = run?.finishing?.merged ? [INTEGRATION_KEY] : run ? integrableTasks(run).map((s) => s.agent!.key) : []
    if (!run || keys.length === 0) return
    settling.add(runId)
    setIntegration(convId, runId, 'merging')
    try {
      await stopPlays(convId, runId)
      // 「リポジトリにも置く」なら、取り込む前に、合わせた結果に作業ノートを置く（置けなくても、取り込みは続ける）
      const note = find(convId)?.note
      if (run.finishing?.merged && note?.inRepo && noteLength(note) > 0) {
        await platform.agents!.integration?.writeNote?.(convId, runId, `# ${t.note.title}\n\n${noteText(note)}\n`).catch(() => undefined)
      }
      const outcome = await platform.agents!.integrate(convId, runId, keys)
      if (outcome.ok) {
        // 残っている作業用のコピーを片付ける。取り込まなかった作業（中止したものなど）のブランチは、残す
        await platform.agents!.cleanup(convId, runId, false).catch(() => undefined)
        // 並列で全部を合わせて開くために、その場で合わせたコピー（integ）は、作業ごとに取り込んだあとは要らない。ブランチごと消す
        if (run.direct && !run.finishing?.merged && run.play?.[INTEGRATION_KEY]) await platform.agents!.cleanupTask(convId, runId, INTEGRATION_KEY, true).catch(() => undefined)
        const left = run.finishing?.merged ? [] : (run.board ?? []).filter((s) => s.agent && !keys.includes(s.agent.key))
        setIntegration(convId, runId, 'merged', {
          ...(left.length > 0 ? { branches: agentBranches({ ...run, board: left }) } : {}),
          ...(outcome.large?.length ? { large: outcome.large } : {}),
          ...(auto && outcome.before && outcome.after ? { auto: { before: outcome.before, after: outcome.after, at: Date.now() } } : {}),
          autoStop: undefined,
        })
      } else {
        const taskId = run.board?.find((s) => s.agent?.key === outcome.task)?.taskId
        setIntegration(convId, runId, 'pending', {
          problem: { reason: outcome.reason === 'conflict' ? 'conflict' : 'dirty', files: outcome.files, taskId },
          // 自動で取り込もうとして、止まった：理由を控えて、人に任せる
          ...(auto ? { autoStop: [integrateStop(outcome.reason, outcome.files, taskId)] } : {}),
        })
        // ぶつかって止まった：人が直すことになる（「効果を測る」の、人の手間）
        if (outcome.reason === 'conflict') updateRun(convId, runId, (r) => ({ ...r, effort: { ...r.effort, conflicts: (r.effort?.conflicts ?? 0) + 1 } }))
      }
    } catch (err) {
      setIntegration(convId, runId, 'pending', { problem: { reason: 'error', files: [], detail: errorText(err) }, ...(auto ? { autoStop: [integrateStop('error', [])] } : {}) })
    } finally {
      settling.delete(runId)
    }
  }

  /**
   * 0.6.13：実行が終わったとき：マネージャー型・並列で、自動で取り込む設定なら、合格したかを確かめる。
   * 合格していれば、取り込む（送る・PR にするは、しない）。していなければ、理由を控えて、人に任せる（いつもどおりのボタン）
   */
  function autoIntegrateAfter(convId: string, runId: string): void {
    const conv = find(convId)
    const run = conv?.runs.find((r) => r.id === runId)
    if (!conv || !run || run.integration?.status !== 'pending' || !platform.agents || settling.has(runId)) return
    // 人が止めた実行は、人が自分で決める（「最後まで終わっていません」の知らせは、出さない）
    if (run.status === 'stopped') return
    if (!autoIntegrable(run) || !autoIntegrateOn(conv, state.settings)) return
    const check = autoIntegrateCheck(run)
    // 前の判定（あとから見直す前のもの）と、閉じた印は、新しい判定で置き換える
    updateRun(convId, runId, (r) => {
      if (!r.integration) return r
      const { autoStop: _stop, noticed: _noticed, ...rest } = r.integration
      return { ...r, integration: check.ok ? rest : { ...rest, autoStop: check.reasons } }
    })
    if (check.ok) void integrateRun(convId, runId, true)
  }

  /** 0.6.13：自動で取り込んだものを、取り消す（取り込みの分だけを戻すコミットを足す。あとで足したコミットは、そのまま） */
  async function undoAutoIntegration(convId: string, runId: string): Promise<void> {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    const auto = run?.integration?.auto
    if (!run || run.integration?.status !== 'merged' || !auto || settling.has(runId) || !platform.agents?.revertIntegration) return
    settling.add(runId)
    setIntegration(convId, runId, 'reverting', { undoProblem: undefined })
    try {
      const outcome = await platform.agents.revertIntegration(convId, runId, auto.before, auto.after)
      if (outcome.ok) {
        setIntegration(convId, runId, 'reverted', { reverted: { at: Date.now(), ...(outcome.commit ? { commit: outcome.commit } : {}) } })
      } else {
        const reason = outcome.reason === 'conflict' || outcome.reason === 'missing' ? outcome.reason : 'dirty'
        setIntegration(convId, runId, 'merged', { undoProblem: { reason, files: outcome.files } })
      }
    } catch (err) {
      setIntegration(convId, runId, 'merged', { undoProblem: { reason: 'error', files: [], detail: errorText(err) } })
    } finally {
      settling.delete(runId)
    }
  }

  /** 0.6.13：自動の結果の知らせを閉じる（カードには、残る） */
  function closeAutoNotice(convId: string, runId: string): void {
    if (!find(convId)) return
    updateRun(convId, runId, (r) => (r.integration && (r.integration.auto || r.integration.autoStop) ? { ...r, integration: { ...r.integration, noticed: true } } : r))
  }

  /** 「ブランチのまま残す」（作業用のコピーだけ片付ける）／「捨てる」（ブランチも消す） */
  async function settleRun(convId: string, runId: string, discard: boolean): Promise<void> {
    const run = pendingRun(convId, runId) ?? (discard ? keptRun(convId, runId) : undefined)
    if (!run) return
    settling.add(runId)
    try {
      await stopPlays(convId, runId)
      await platform.agents!.cleanup(convId, runId, discard)
      setIntegration(convId, runId, discard ? 'discarded' : 'kept', discard ? {} : { branches: agentBranches(run) })
      // 0.6.1（ISSUES 241）：捨てた実行で、マネージャーがノートに書いた決めごとを外す（人の行は残して、印を付ける）
      if (discard && run.noteWritten) updateConv(convId, (c) => (c.note ? { ...c, note: revertRunNote(c.note, run.noteDelta, run.noteHumanStart) } : c))
    } catch (err) {
      // pending → pending は遷移ではないので、理由だけを書き足す
      updateRun(convId, runId, (r) => (r.integration ? { ...r, integration: { ...r.integration, problem: { reason: 'error', files: [], detail: errorText(err) } } } : r))
    } finally {
      settling.delete(runId)
    }
  }


  // ---- 0.6.0（D）：PR にして見張る ----

  /** PR を見直す間隔（CI を待っているあいだ）と、そうでないとき */
  const PR_POLL_MS = 30_000
  const PR_IDLE_MS = 120_000
  let prTimer: ReturnType<typeof setTimeout> | undefined

  const setPr = (convId: string, runId: string, patch: Partial<PullRequest>): void =>
    updateRun(convId, runId, (r) => (r.pr ? { ...r, pr: { ...r.pr, ...patch } } : r))

  /** 「PR にする」（まだ無ければ作る）・「PR を更新」（作り直したブランチを、送り直す）。送るのは、人が押したこのときだけ */
  async function pushPr(convId: string, runId: string): Promise<void> {
    const conv = find(convId)
    const run = conv?.runs.find((r) => r.id === runId)
    const status = run?.integration?.status
    if (!conv || !run || !platform.agents?.pr || !platform.mcp || (status !== 'pending' && status !== 'pr') || isRunOpen(run.status) || settling.has(runId)) return
    const fail = (detail: string): void => {
      if (run.pr) setPr(convId, runId, { busy: false, error: detail })
      else updateRun(convId, runId, (r) => (r.integration ? { ...r, integration: { ...r.integration, problem: { reason: 'error', files: [], detail } } } : r))
    }
    const server = run.pr ? mcpServers.find((s) => s.id === run.pr!.serverId) : githubServer(mcpServers)
    if (!server) return fail(t.pr.noServer)
    const keys = prKeys(run)
    if (keys.length === 0) return fail(t.pr.nothing)
    settling.add(runId)
    if (run.pr) setPr(convId, runId, { busy: true, error: undefined })
    try {
      await stopPlays(convId, runId)
      const prep = await platform.agents.pr.prepare(convId, runId, keys)
      if (!prep.ok) {
        const taskId = run.board?.find((s) => s.agent?.key === prep.conflict)?.taskId ?? prep.conflict ?? '?'
        return fail(t.agents.integration.conflict(taskId, prep.files.join('、')))
      }
      if (!prep.owner || !prep.repo) return fail(t.pr.noOwner)
      await platform.agents.pr.push(convId, runId)
      if (run.pr?.number) {
        setPr(convId, runId, { head: prep.head, pushes: run.pr.pushes + 1, ci: 'pending', checks: [], fixing: false, busy: false, error: undefined })
      } else {
        const request = conv.entries.find((e) => e.runId === runId && e.seatId === null)?.content ?? ''
        const { title, body } = prText(run, request)
        const made = await platform.mcp.call(server.id, CREATE_TOOL, { owner: prep.owner, repo: prep.repo, title, head: prep.branch, base: prep.base, body })
        if (made.isError) return fail(t.pr.createFailed(made.content.slice(0, 300)))
        const { number, url } = parseCreated(made.content)
        const pr: PullRequest = { serverId: server.id, owner: prep.owner, repo: prep.repo, branch: prep.branch, base: prep.base, head: prep.head, ...(number ? { number } : {}), ...(url ? { url } : {}), pushes: 1, ci: 'pending', checks: [], comments: [], state: 'open' }
        updateRun(convId, runId, (r) => ({ ...r, pr }))
        setIntegration(convId, runId, 'pr')
      }
      schedulePrWatch(5_000)
    } catch (err) {
      fail(errorText(err))
    } finally {
      settling.delete(runId)
    }
  }

  /** CI とレビューのコメントを、読み直す */
  async function refreshPr(convId: string, runId: string): Promise<void> {
    const pr = find(convId)?.runs.find((r) => r.id === runId)?.pr
    if (!pr?.number || !platform.mcp || pr.state === 'merged' || pr.state === 'closed') return
    const args = { owner: pr.owner, repo: pr.repo, pullNumber: pr.number }
    try {
      const [status, comments, info] = await Promise.all([
        platform.mcp.call(pr.serverId, READ_TOOL, { method: 'get_status', ...args }),
        platform.mcp.call(pr.serverId, READ_TOOL, { method: 'get_review_comments', ...args }),
        platform.mcp.call(pr.serverId, READ_TOOL, { method: 'get', ...args }),
      ])
      const state = info.isError ? undefined : parseState(info.content)
      if (state === 'merged' || state === 'closed') settleByPr(convId, runId, state)
      setPr(convId, runId, {
        ...(status.isError ? {} : parseStatus(status.content)),
        ...(comments.isError ? {} : { comments: parseComments(comments.content) }),
        ...(state ? { state } : {}),
        checkedAt: Date.now(),
        error: status.isError ? t.pr.readFailed(status.content.slice(0, 200)) : undefined,
      })
    } catch (err) {
      setPr(convId, runId, { checkedAt: Date.now(), error: errorText(err) })
    }
  }

  /**
   * 0.6.42：PR がマージされた・閉じられたら、その会話を「片づけた」へ（その会話の最後の PR で、動いていない・答えを待っていない・
   * 人が置き場所を決めていないときだけ）。会話の中身も作業用のコピーも、消さない
   */
  function settleByPr(convId: string, runId: string, how: 'merged' | 'closed'): void {
    const conv = find(convId)
    if (!conv || conv.shelf) return
    const lastPr = [...conv.runs].reverse().find((r) => r.pr)
    if (lastPr?.id !== runId || conv.runs.some((r) => isRunOpen(r.status)) || (conv.approvals ?? []).length > 0 || conv.askIntegrate) return
    shelve(convId, 'done', how)
  }

  /** 開いている PR を、決まった間隔で見直す（CI を待っているあいだは短く） */
  function schedulePrWatch(delay: number): void {
    if (prTimer) clearTimeout(prTimer)
    prTimer = setTimeout(() => void watchPrs(), delay)
  }
  async function watchPrs(): Promise<void> {
    prTimer = undefined
    let waiting = false
    let open = false
    for (const conv of state.conversations) {
      for (const run of conv.runs) {
        const pr = run.pr
        if (!pr?.number || pr.state === 'merged' || pr.state === 'closed' || run.integration?.status !== 'pr') continue
        open = true
        if (pr.ci === 'pending' || Date.now() - (pr.checkedAt ?? 0) >= PR_IDLE_MS) await refreshPr(conv.id, run.id)
        if (find(conv.id)?.runs.find((r) => r.id === run.id)?.pr?.ci === 'pending') waiting = true
        await autoFixPr(conv.id, run.id)
      }
    }
    if (open) schedulePrWatch(waiting ? PR_POLL_MS : PR_IDLE_MS)
  }

  /**
   * 0.6.42：CI が失敗していて、自動で直してもらう設定なら、決めた席に、CI の失敗だけを渡して直してもらう（上限の回数まで）。
   * 会話が動いている・答えを待っている・直してもらったあと送り直していない・送っている最中は、頼まない。送り直すのは、人
   */
  async function autoFixPr(convId: string, runId: string): Promise<void> {
    const conv = find(convId)
    const run = conv?.runs.find((r) => r.id === runId)
    const pr = run?.pr
    const auto = pr?.autoFix
    if (!conv || !run || !pr || !auto || pr.ci !== 'failure' || pr.fixing || pr.busy || auto.used >= auto.max) return
    if (pr.state === 'merged' || pr.state === 'closed' || run.integration?.status !== 'pr') return
    if (conv.runs.some((r) => isRunOpen(r.status)) || (conv.approvals ?? []).length > 0 || conv.askIntegrate) return
    if (!conv.seats.some((s) => s.id === auto.seatId)) return
    setPr(convId, runId, { autoFix: { ...auto, used: auto.used + 1 } })
    await fixPr(convId, runId, auto.seatId, true)
  }

  /** 0.6.42：自動で直してもらうかを決める（seatId が null ならやめる）。決め直すと、頼んだ回数は 0 から */
  function setPrAutoFix(convId: string, runId: string, seatId: unknown, max: unknown): void {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    if (!run?.pr) return
    if (seatId === null) {
      updateRun(convId, runId, (r) => {
        if (!r.pr) return r
        const { autoFix: _a, ...pr } = r.pr
        return { ...r, pr }
      })
      return
    }
    if (typeof seatId !== 'string' || !find(convId)?.seats.some((s) => s.id === seatId)) return
    const limit = typeof max === 'number' && AUTO_FIX_MAX.includes(max) ? max : AUTO_FIX_MAX[1]
    setPr(convId, runId, { autoFix: { seatId, max: limit, used: 0 } })
    schedulePrWatch(1_000)
  }

  /** 失敗した CI と、レビューのコメントを、その席の作業者に渡して、直してもらう（同じ作業用のコピーで）。ciOnly は、自動のとき */
  async function fixPr(convId: string, runId: string, seatId: string, ciOnly = false): Promise<void> {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    if (!run?.pr || run.integration?.status !== 'pr' || typeof seatId !== 'string') return
    const ask = fixRequest(run.pr, ciOnly)
    if (!ask) return
    setPr(convId, runId, { asked: [...(run.pr.asked ?? []), ...ask.ids].slice(-200), fixing: true })
    await messageSeat(convId, seatId, ask.text, false)
  }

  // ---- 0.6.24：決まった時間に動かす（その時刻に、決めた依頼を送る。人が送るのと同じ流れ） ----
  // 0.8.46：会話ごとに、予定をいくつも。予定ごとに、その時間に、前の回から届いたメールを全部読んで、依頼に添えられる

  /** 時刻を見る間隔 */
  const SCHEDULE_TICK_MS = 30_000
  let scheduleTimer: ReturnType<typeof setTimeout> | undefined
  /** いま動かしている予定（メールを読んでいるあいだに、同じ予定を2回動かさない） */
  const firing = new Set<string>()

  /** オンの予定があるときだけ、次に見る時を決める（無ければ、見ない） */
  function armSchedules(): void {
    if (scheduleTimer) clearTimeout(scheduleTimer)
    scheduleTimer = undefined
    if (!state.conversations.some((c) => c.schedules?.some((s) => s.enabled))) return
    scheduleTimer = setTimeout(() => void tickSchedules(), SCHEDULE_TICK_MS)
  }

  async function tickSchedules(now = Date.now()): Promise<void> {
    scheduleTimer = undefined
    for (const conv of state.conversations) {
      for (const s of conv.schedules ?? []) {
        const slot = dueSlot(s, now)
        if (slot === undefined) continue
        await fireSchedule(conv.id, s.id, now, slot)
      }
    }
    armSchedules()
  }

  /** 0.8.46：予定を1つ書き換える */
  function updateSchedule(convId: string, scheduleId: string, fn: (s: Schedule) => Schedule): void {
    updateConv(convId, (c) => (c.schedules?.some((s) => s.id === scheduleId) ? { ...c, schedules: c.schedules.map((s) => (s.id === scheduleId ? fn(s) : s)) } : c))
  }

  /** 0.8.46：メールを読む（読むだけ。既読にしない）。読めなければ、訳 */
  async function readScheduleMail(s: Schedule, now: number): Promise<{ items: ScheduleMailItem[] } | { error: string }> {
    if (!s.mail) return { items: [] }
    if (!platform.mail) return { error: t.watch.errors.noMail }
    try {
      const items = await platform.mail.list(s.mail.mailboxId, '', mailSinceSec(s, now), s.mailSeen ?? [], s.mail.max)
      return { items: items.filter((m) => !(s.mailSeen ?? []).includes(m.uid)) }
    } catch (err) {
      const code = String(err).split(':')[0]
      return { error: (t.vault.errors[code] ?? errorText(err)).slice(0, 200) }
    }
  }

  /**
   * 0.6.42：予定の1回を動かす（slot が無ければ「今すぐ動かす」）。動かさない訳があれば、見送った訳を残す。
   * 新しい会話で動かす予定は、同じ設定（席・方式・予算・上限・作業場所）の会話を作って、そこへ送る。
   * 0.8.46：前の実行が動いている・答えを待っているときは、待つ上限（15 分）のあいだは、次に見る時にもう一度試す（同じ時刻の予定が2つあっても、落とさない）。
   * メールを読む予定は、前の回から届いたメールを読んで、依頼に添える（読めない・無くて動かさないときは、見送った訳を残す。見送った回のメールは、次の回に渡す）
   */
  async function fireSchedule(convId: string, scheduleId: string | undefined, now: number, slot?: number): Promise<void> {
    const conv = find(convId)
    const s = scheduleId ? conv?.schedules?.find((x) => x.id === scheduleId) : conv?.schedules?.[0]
    if (!conv || !s || !s.text.trim()) return
    const key = `${convId}/${s.id}`
    if (firing.has(key)) return
    firing.add(key)
    try {
      const toNew = s.target === 'new'
      const prevId = toNew ? s.history?.find((h) => h.convId)?.convId : undefined
      const manager = resolveMode(conv.mode, conv.seats.length) === 'manager'
      let skip: ScheduleSkip | undefined = scheduleSkip(conv, !!sendBlocker(conv, state.keys, state.models), !toNew && manager && !!platform.agents && !!unintegratedRun(conv), prevId ? find(prevId) : undefined, s.target)
      // 待つ上限の中なら、見送らずに、次に見る時にもう一度
      if (skip === 'busy' && slot !== undefined && now - slot < SCHEDULE_GRACE_MS - SCHEDULE_TICK_MS) return
      let mail: ScheduleMailItem[] | undefined
      let error: string | undefined
      if (!skip && s.mail) {
        // 読んでいるあいだに、同じ回を2回動かさない
        if (slot !== undefined) updateSchedule(convId, s.id, (x) => ({ ...x, lastSlot: slot }))
        const read = await readScheduleMail(s, now)
        if ('error' in read) {
          skip = 'mail'
          error = read.error
        } else {
          mail = read.items
          if (mail.length === 0 && s.mail.skipEmpty) skip = 'nomail'
        }
      }
      const live = find(convId)
      const current = live?.schedules?.find((x) => x.id === s.id)
      // 読んでいるあいだに、予定を消した・会話を消した
      if (!live || !current) return
      const target = !skip && toNew ? spawnScheduled(live, now) : undefined
      const entry: ScheduleRun = {
        at: now,
        result: skip ? 'skipped' : 'started',
        ...(skip ? { reason: skip } : {}),
        ...(slot === undefined ? { manual: true } : {}),
        ...(target ? { convId: target } : {}),
        ...(mail && !skip ? { mails: mail.length } : {}),
        ...(error ? { error } : {}),
      }
      updateSchedule(convId, s.id, (x) => {
        const recorded = { ...recordRun(x, entry), ...(slot !== undefined ? { lastSlot: Math.max(slot, x.lastSlot ?? -Infinity) } : {}) }
        return mail && !skip ? markMailed(recorded, mail.map((m) => m.uid), now) : recorded
      })
      if (skip) return
      const g = t.schedule
      const text = mail ? scheduleMailText(current.text, mail, { title: g.mailTitle, none: g.mailNone, note: t.watch.eventsNote, item: g.mailItem }, (ms) => whenText(ms)) : current.text
      await send(target ?? convId, text, undefined, undefined, undefined, undefined, undefined, { autoApprove: current.autoApprove === true })
    } finally {
      firing.delete(key)
    }
  }

  /** 0.8.46：メールの届いた時刻（この PC の時刻） */
  function whenText(ms: number): string {
    const d = new Date(ms)
    return t.schedule.when(d.getMonth() + 1, d.getDate(), t.schedule.days[d.getDay()], `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`)
  }

  /** 0.6.42：予定の回のための、新しい会話（同じ席・方式・予算・上限・作業場所。会話の中身と予定は写さない） */
  function spawnScheduled(conv: Conversation, now: number): string {
    const id = newId()
    const d = new Date(now)
    const when = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    const next: Conversation = {
      id,
      title: t.schedule.runTitle(conv.title, when),
      createdAt: now,
      updatedAt: now,
      seats: conv.seats,
      ...(conv.bench ? { bench: conv.bench } : {}),
      mode: conv.mode,
      budgetUsd: conv.budgetUsd,
      entries: [],
      runs: [],
      ...(conv.workspace ? { workspace: conv.workspace } : {}),
      ...(conv.memoryOff ? { memoryOff: conv.memoryOff } : {}),
      ...(conv.playCheckOff ? { playCheckOff: conv.playCheckOff } : {}),
      ...(conv.autoIntegrate !== undefined ? { autoIntegrate: conv.autoIntegrate } : {}),
      ...(conv.limits ? { limits: conv.limits } : {}),
    }
    state = { ...state, conversations: [next, ...state.conversations] }
    publish({ type: 'conversation', conversation: next })
    queueSave(id)
    return id
  }

  /**
   * 決まった時間の予定を決める・やめる。今日の時刻をもう過ぎていれば、次の回から（決めてすぐには動かさない）。
   * 0.8.46：add は新しい予定を足す。scheduleId はその予定を書き換える（null は、その予定を消す）。
   * どちらも無いもの（0.8.45 までの画面から）は、1つ目の予定を書き換える（null は、1つ目を消す）
   */
  function setSchedule(convId: string, raw: unknown, scheduleId?: unknown, add?: unknown): void {
    const conv = find(convId)
    if (!conv) return
    const list = conv.schedules ?? []
    const id = typeof scheduleId === 'string' ? scheduleId : add === true ? undefined : list[0]?.id
    const old = id ? list.find((s) => s.id === id) : undefined
    if (raw === null) {
      if (!old) return
      updateConv(convId, (c) => {
        const rest = (c.schedules ?? []).filter((s) => s.id !== old.id)
        if (rest.length > 0) return { ...c, schedules: rest }
        const { schedules: _s, ...without } = c
        return without
      })
      return armSchedules()
    }
    // 書き換える予定が、もう無い（ほかの画面で消した）
    if (typeof scheduleId === 'string' && !old) return
    if (!old && list.length >= SCHEDULES_MAX) return
    const nextId = old?.id ?? newScheduleId(list, () => newId().replace(/-/g, '').slice(0, 10))
    const next = normalizeSchedule(raw, nextId)
    if (!next) return
    const passed = passedSlot(next, Date.now())
    const lastSlot = Math.max(old?.lastSlot ?? -Infinity, passed ?? -Infinity)
    const { lastSlot: _l, last: _x, history: _h, mailSince: _ms, mailSeen: _mn, ...fresh } = next
    // 受け箱を変えたら、読んだ印は使わない（次の回は、24 時間前から）
    const sameBox = !!old?.mail && !!fresh.mail && old.mail.mailboxId === fresh.mail.mailboxId
    const merged: Schedule = {
      ...fresh,
      id: nextId,
      ...(Number.isFinite(lastSlot) ? { lastSlot } : {}),
      ...(old?.last ? { last: old.last } : {}),
      ...(old?.history ? { history: old.history } : {}),
      ...(sameBox && old?.mailSince !== undefined ? { mailSince: old.mailSince } : {}),
      ...(sameBox && old?.mailSeen ? { mailSeen: old.mailSeen } : {}),
    }
    updateConv(convId, (c) => {
      const cur = c.schedules ?? []
      return { ...c, schedules: cur.some((s) => s.id === nextId) ? cur.map((s) => (s.id === nextId ? merged : s)) : [...cur, merged] }
    })
    armSchedules()
  }

  // ---- 0.6.65：出来事で動かす（決まった送り主のメール・新しい Issue・CI の失敗。会話ごとに1つ） ----

  let watchTimer: ReturnType<typeof setTimeout> | undefined
  /** いま確かめている会話（同じ会話を、2つ同時に確かめない） */
  const watching = new Set<string>()

  /** オンのものがあるときだけ、次に確かめる時を決める */
  function armWatches(): void {
    if (watchTimer) clearTimeout(watchTimer)
    watchTimer = undefined
    if (!state.conversations.some((c) => c.watch?.enabled)) return
    watchTimer = setTimeout(() => void tickWatches(), WATCH_TICK_MS)
  }

  async function tickWatches(): Promise<void> {
    watchTimer = undefined
    for (const conv of state.conversations.filter((c) => c.watch?.enabled)) await checkWatch(conv.id)
    armWatches()
  }

  const setWatchState = (convId: string, fn: (w: Watch) => Watch): void => updateConv(convId, (c) => (c.watch ? { ...c, watch: fn(c.watch) } : c))

  /** 出来事を探す（読むだけ）。見つけたもの（新しいかどうかは、まだ分けない）か、確かめられない訳 */
  async function lookWatch(convId: string, w: Watch): Promise<{ events: WatchEvent[] } | { error: string }> {
    const g = t.watch
    if (w.kind === 'mail') {
      if (!platform.mail || !w.mailboxId || !w.sender) return { error: g.errors.noMail }
      const since = Math.floor((w.primedAt ?? Date.now()) / 1000)
      const skip = (w.seen ?? []).map((k) => Number(k.split(':')[1])).filter((n) => Number.isInteger(n) && n > 0)
      try {
        const items = await platform.mail.list(w.mailboxId, w.sender, since, skip)
        return { events: mailEvents(items, w.subject, g.mailTitle) }
      } catch (err) {
        const code = String(err).split(':')[0]
        return { error: t.vault.errors[code] ?? errorText(err) }
      }
    }
    if (!platform.mcp) return { error: g.errors.noGithub }
    const repo = find(convId)?.workspace ? await platform.agents?.pr?.repo?.(convId).catch(() => null) : null
    if (!find(convId)?.workspace) return { error: t.issues.noWorkspace }
    if (!repo) return { error: t.issues.noRepo }
    const usable = (name: string) => mcpServers.find((s) => s.enabled && s.status === 'ready' && s.tools.some((x) => x.name === name && x.enabled && !x.changed))
    try {
      if (w.kind === 'issue') {
        const server = usable(LIST_TOOL)
        if (!server) return { error: t.issues.noServer }
        let res = await platform.mcp.call(server.id, LIST_TOOL, listArgs(repo.owner, repo.repo, true, 10))
        // 古い版の道具は、state が小文字
        if (res.isError) res = await platform.mcp.call(server.id, LIST_TOOL, listArgs(repo.owner, repo.repo, false, 10))
        const events = res.isError ? undefined : issueEvents(res.content, w.label)
        if (!events) return { error: res.isError ? t.issues.failed(res.content.slice(0, 200)) : t.issues.unreadable }
        // 新しい Issue だけ、本文も読む（外から来た文として渡す）
        const found = issueServer(mcpServers)
        const fresh = w.primedAt === undefined ? [] : freshEvents(w, events).slice(0, WATCH_EVENTS_MAX)
        for (const e of fresh) {
          if (!found || !e.n) break
          const one = await platform.mcp.call(found.server.id, found.readTool, readArgs(found.readTool, repo.owner, repo.repo, e.n)).catch(() => undefined)
          const issue = one && !one.isError ? parseIssue(one.content) : undefined
          if (issue?.body) e.body = issue.body
        }
        return { events }
      }
      const server = usable(CI_TOOL)
      if (!server) return { error: g.errors.noActions }
      const res = await platform.mcp.call(server.id, CI_TOOL, { method: 'list_workflow_runs', owner: repo.owner, repo: repo.repo, perPage: 20 })
      const events = res.isError ? undefined : ciEvents(res.content, w.branch)
      if (!events) return { error: res.isError ? t.issues.failed(res.content.slice(0, 200)) : t.issues.unreadable }
      return { events }
    } catch (err) {
      return { error: t.issues.failed(errorText(err)) }
    }
  }

  /**
   * 出来事を確かめる。初めてなら、今あるものを見ただけにする。新しいものがあれば、決めた依頼に添えて送る。
   * 動かせないときは、見たことにしない（次に確かめたときに、もう一度試す）
   */
  async function checkWatch(convId: string): Promise<void> {
    const w0 = find(convId)?.watch
    if (!w0?.enabled || watching.has(convId)) return
    watching.add(convId)
    try {
      const found = await lookWatch(convId, w0)
      const conv = find(convId)
      const w = conv?.watch
      const now = Date.now()
      // 確かめているあいだに、決め直した・やめたときは、その結果を使わない
      if (!conv || !w?.enabled || w.kind !== w0.kind || w.sender !== w0.sender || w.mailboxId !== w0.mailboxId || w.label !== w0.label || w.branch !== w0.branch || w.subject !== w0.subject) return
      if ('error' in found) return setWatchState(convId, (x) => ({ ...x, checkedAt: now, error: found.error }))
      if (w.primedAt === undefined) return setWatchState(convId, (x) => primeWatch(x, found.events, now))
      const fresh = freshEvents(w, found.events).slice(0, WATCH_EVENTS_MAX)
      if (fresh.length === 0) return setWatchState(convId, (x) => ({ ...x, checkedAt: now, error: undefined, waiting: undefined }))
      const toNew = w.target === 'new'
      const prevId = toNew ? w.history?.find((h) => h.convId)?.convId : undefined
      const manager = resolveMode(conv.mode, conv.seats.length) === 'manager'
      const skip = scheduleSkip(conv, !!sendBlocker(conv, state.keys, state.models), !toNew && manager && !!platform.agents && !!unintegratedRun(conv), prevId ? find(prevId) : undefined, w.target)
      if (skip) return setWatchState(convId, (x) => ({ ...x, checkedAt: now, error: undefined, waiting: skip }))
      const target = toNew ? spawnScheduled(conv, now) : undefined
      setWatchState(convId, (x) => markWatched(x, fresh, now, target))
      await send(target ?? convId, watchText(w, fresh, { title: t.watch.eventsTitle(fresh.length), note: t.watch.eventsNote, event: t.watch.eventHead }), undefined, undefined, undefined, undefined, undefined, { autoApprove: w.autoApprove === true, event: true })
    } finally {
      watching.delete(convId)
    }
  }

  /** 0.6.65：「留守のあいだに」のまとめで、見たことにする（動いている回は、そのまま） */
  function markAwaySeen(runs: unknown): void {
    if (!Array.isArray(runs)) return
    for (const item of runs.slice(0, 500)) {
      const { convId, runId } = (item ?? {}) as { convId?: unknown; runId?: unknown }
      if (typeof convId !== 'string' || typeof runId !== 'string') continue
      const run = find(convId)?.runs.find((r) => r.id === runId)
      if (!run?.scheduled || run.awaySeen || run.status === 'running') continue
      updateRun(convId, runId, (r) => ({ ...r, awaySeen: true }))
    }
  }

  /** 出来事で動かすことを決める・やめる。確かめる先が変わったら、もう一度「初めて」から */
  function setWatch(convId: string, raw: unknown): void {
    const conv = find(convId)
    if (!conv) return
    if (raw === null) {
      updateConv(convId, (c) => {
        const { watch: _w, ...rest } = c
        return rest
      })
      return armWatches()
    }
    const next = applyWatchInput(conv.watch, raw)
    if (!next) return
    updateConv(convId, (c) => ({ ...c, watch: next }))
    armWatches()
    // 決めたら、すぐ一度確かめる（初めてなら、今あるものを見ただけにする）
    if (next.enabled) void checkWatch(convId)
  }

  // ---- 0.6.24：GitHub の Issue から作業を始める（読むだけ。選んだ Issue は、頼んだ画面の入力欄に入る） ----

  /** Issue を読むための、サーバーとリポジトリ。無ければ、画面に出す訳 */
  async function issueSource(convId: string): Promise<{ serverId: string; readTool: string; owner: string; repo: string } | { error: string }> {
    const found = issueServer(mcpServers)
    if (!found || !platform.mcp) return { error: t.issues.noServer }
    if (!find(convId)?.workspace) return { error: t.issues.noWorkspace }
    const repo = await platform.agents?.pr?.repo?.(convId).catch(() => null)
    if (!repo) return { error: t.issues.noRepo }
    return { serverId: found.server.id, readTool: found.readTool, owner: repo.owner, repo: repo.repo }
  }

  async function listIssues(convId: string, by: string | undefined): Promise<void> {
    try {
      const src = await issueSource(convId)
      if ('error' in src) return publish({ type: 'issue_list', convId, error: src.error, ...(by ? { by } : {}) })
      const ask = (upper: boolean, perPage: number) => platform.mcp!.call(src.serverId, LIST_TOOL, listArgs(src.owner, src.repo, upper, perPage))
      let upper = true
      let res = await ask(true, LIST_PAGE_SIZES[0])
      // 古い版の道具は、state が小文字
      if (res.isError) {
        upper = false
        res = await ask(false, LIST_PAGE_SIZES[0])
      }
      let items = res.isError ? undefined : readIssueList(res.content)
      // 0.6.25：答えが長すぎて切れたなど、読めないときは、数を減らして頼み直す
      for (const size of LIST_PAGE_SIZES.slice(1)) {
        if (items || res.isError) break
        res = await ask(upper, size)
        if (!res.isError) items = readIssueList(res.content)
      }
      if (res.isError) return publish({ type: 'issue_list', convId, error: t.issues.failed(res.content.slice(0, 200)), ...(by ? { by } : {}) })
      if (!items) return publish({ type: 'issue_list', convId, error: t.issues.unreadable, ...(by ? { by } : {}) })
      publish({ type: 'issue_list', convId, items, ...(by ? { by } : {}) })
    } catch (err) {
      publish({ type: 'issue_list', convId, error: t.issues.failed(errorText(err)), ...(by ? { by } : {}) })
    }
  }

  async function readIssue(convId: string, issueNumber: number, by: string | undefined): Promise<void> {
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) return
    try {
      const src = await issueSource(convId)
      if ('error' in src) return publish({ type: 'issue_text', convId, error: src.error, ...(by ? { by } : {}) })
      const res = await platform.mcp!.call(src.serverId, src.readTool, readArgs(src.readTool, src.owner, src.repo, issueNumber))
      const issue = res.isError ? undefined : parseIssue(res.content)
      if (!issue) return publish({ type: 'issue_text', convId, error: t.issues.failed(res.content.slice(0, 200)), ...(by ? { by } : {}) })
      publish({ type: 'issue_text', convId, issue, ...(by ? { by } : {}) })
    } catch (err) {
      publish({ type: 'issue_text', convId, error: t.issues.failed(errorText(err)), ...(by ? { by } : {}) })
    }
  }

  // ---- 作ったものを開く（Web のものを、この PC の中だけで動かす。0.6.16 から、チャットで「開いて」と頼んだときだけ） ----

  /** 動かしているものの様子を、決まった間隔で読む（実行ID/鍵 → 止めるための手がかり） */
  const playWatches = new Map<string, ReturnType<typeof setInterval>>()

  /**
   * 開いたものの様子を書き換える。0.6.17：頼まれた発言（noteEntry）は、書き換えても残す。
   * 様子が変わったら（同意のあとに開いた・窓を閉じた・しばらく使わなかった・止まった）、その発言の下に1行を足す。
   * チャットで「止めて」と頼んで止めるときは、返事に1行が付くので、quiet で足さない
   */
  const setPlay = (convId: string, runId: string, key: string, fn: (p: PlayState | undefined) => PlayState, quiet = false): void => {
    const before = find(convId)?.runs.find((r) => r.id === runId)?.play?.[key]
    const after = keepNoteEntry(before, fn(before))
    updateRun(convId, runId, (r) => ({ ...r, play: { ...r.play, [key]: after } }))
    if (!quiet) notePlayChange(convId, before, after)
  }

  const keepNoteEntry = (before: PlayState | undefined, after: PlayState): PlayState =>
    before?.noteEntry && after.noteEntry === undefined ? { ...after, noteEntry: before.noteEntry } : after

  function notePlayChange(convId: string, before: PlayState | undefined, after: PlayState): void {
    const entryId = after.noteEntry
    const entry = entryId ? find(convId)?.entries.find((e) => e.id === entryId) : undefined
    if (!entry) return
    const last = entry.openNotes?.at(-1)
    const note = playChangeNote(before, after, last?.where, last?.state)
    if (note) addOpenNote(convId, entry.id, note)
  }

  const playHow = (): PlayOpen => state.settings.playOpen ?? 'window'

  function watchPlay(convId: string, runId: string, key: string, id: string): void {
    watchPlayWith(
      `${runId}/${key}`,
      id,
      () => find(convId)?.runs.find((r) => r.id === runId)?.play?.[key],
      (fn) => setPlay(convId, runId, key, fn),
    )
  }

  /** 動かしているものの様子を読む（実行の成果も、作業場所そのものも。0.6.15 で、読む先と書く先を分けた） */
  function watchPlayWith(watchKey: string, id: string, get: () => PlayState | undefined, set: (fn: (p: PlayState | undefined) => PlayState) => void): void {
    clearInterval(playWatches.get(watchKey))
    const timer = setInterval(() => {
      void platform.play?.status(id).then(
        (view) => {
          const now = get()
          if (!view || now?.id !== id) {
            clearInterval(timer)
            playWatches.delete(watchKey)
            if (now?.id === id && playActive(now)) set((p) => ({ ...p!, status: 'stopped', ...(p?.error ? {} : { error: 'exited' }) }))
            return
          }
          const next = fromView(view, now)
          // 変わったときだけ、記録を書き換える（保存が増えすぎないように）
          if (next.status !== now.status || next.log?.length !== now.log?.length || next.log?.at(-1) !== now.log?.at(-1)) set(() => next)
          if (!view.running) {
            clearInterval(timer)
            playWatches.delete(watchKey)
          }
        },
        () => undefined,
      )
    }, 2000)
    playWatches.set(watchKey, timer)
  }

  /**
   * 0.6.15：その作業場所で、作ったものを動かして開くことを許してあるか。会話の写しに無ければ、作業場所を読み直す
   * （同じ作業場所を、別の会話で許したあとに、また聞かないように。読み直しでは、待っていたものを動かさない）
   */
  async function playAllowed(convId: string, flight: string): Promise<boolean | 'busy'> {
    if (find(convId)?.workspace?.play) return true
    // 読み直しの間に、同じものをもう一度押しても、二重に動かさない
    if (playChecking.has(flight)) return 'busy'
    playChecking.add(flight)
    try {
      await syncWorkspace(convId, false)
    } finally {
      playChecking.delete(flight)
    }
    return find(convId)?.workspace?.play === true
  }
  const playChecking = new Set<string>()

  /**
   * 開く（Web のもの）：その作業用のコピー（key＝作業の鍵か、全部を合わせた integ）を動かして、開く。もう動いていれば、開くだけ。
   * 作業場所への同意がまだなら、同意を待つ（画面のカードで聞く）。並列の「全部を合わせたもの」は、その場で合わせる（ユーザーのブランチには、触らない）。
   * 0.6.16：呼ぶのは、チャットの「開いて」（と、同意を待っていたものを、同意のあとに動かすとき）だけ
   */
  async function startPlay(convId: string, runId: string, key: string, noteEntry?: string): Promise<void> {
    const conv = find(convId)
    const run = conv?.runs.find((r) => r.id === runId)
    if (!conv || !run || !platform.play || !playKeys(run).includes(key)) return
    // 0.6.17：頼まれた発言を覚える（開いた・止まったの1行を、そこに足す）
    if (noteEntry && run.play?.[key]) setPlay(convId, runId, key, (p) => ({ ...p!, noteEntry }), true)
    const note = noteEntry ? { noteEntry } : {}
    const before = run.play?.[key]
    if (before?.status === 'starting') return
    if (before?.status === 'running' && before.id) {
      await platform.play.open(before.id, playHow()).catch(() => undefined)
      return
    }
    const allowed = await playAllowed(convId, `${convId}/${runId}/${key}`)
    // 待っている間に、ほかの呼び出しが始めていれば、何もしない
    if (allowed === 'busy' || playActive(find(convId)?.runs.find((r) => r.id === runId)?.play?.[key])) return
    if (!allowed) {
      setPlay(convId, runId, key, () => ({ status: 'consent', ...note }))
      return
    }
    setPlay(convId, runId, key, () => ({ status: 'starting', ...note }))
    try {
      if (key === INTEGRATION_KEY && run.direct) {
        const keys = doneAgentTasks(run).map((s) => s.agent!.key)
        const built = await platform.agents?.integration?.build(convId, runId, keys, [])
        if (!built?.ok) {
          const files = built?.conflict ? `${built.conflict.task}: ${built.conflict.files.join('、')}` : ''
          setPlay(convId, runId, key, (p) => ({ ...p, status: 'failed', error: 'play_conflict', log: files ? [files] : [] }))
          return
        }
      }
      const view = await platform.play.start(convId, runId, key, playHow())
      setPlay(convId, runId, key, (p) => fromView(view, p))
      if (view.running) watchPlay(convId, runId, key, view.id)
    } catch (err) {
      // 0.6.17：会話に残っていた「許してある」の控えが古かった（Rust の側は、まだ許していない）：読み直して、同意のカードで聞く
      if (errorText(err) === 'play_needs_consent') {
        await syncWorkspace(convId, false)
        setPlay(convId, runId, key, () => ({ status: 'consent', ...note }))
        return
      }
      setPlay(convId, runId, key, () => ({ status: 'failed', error: errorText(err) }))
    }
  }

  /** 書き換わった台本を、人が確かめた。いまの中身を OK として覚えて、秘密を渡して動かし直す */
  async function playWithSecrets(convId: string, runId: string, key: string): Promise<void> {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    const play = run?.play?.[key]
    if (!run || !play?.secretsHeld?.length || !platform.agents?.approveSecrets || !playKeys(run).includes(key)) return
    try {
      await platform.agents.approveSecrets(convId, runId, key)
    } catch (err) {
      setPlay(convId, runId, key, (p) => ({ ...p!, status: 'failed', error: errorText(err) }))
      return
    }
    await stopPlay(convId, runId, key)
    await startPlay(convId, runId, key)
  }

  async function stopPlay(convId: string, runId: string, key: string): Promise<void> {
    const play = find(convId)?.runs.find((r) => r.id === runId)?.play?.[key]
    if (!play?.id || !playActive(play) || !platform.play) return
    await platform.play.stop(play.id).catch(() => undefined)
    setPlay(convId, runId, key, (p) => ({ ...p!, status: 'stopped' }), true)
  }

  // ---- 0.6.15：言葉で開く（開く・止める・フォルダ・VS Code）。0.6.16 から、作ったものを開くのは、これだけ ----

  /** その会話で、言葉で開けるか（作業場所があって、この PC で開ける版のとき） */
  const openable = (conv: Conversation): boolean => !!conv.workspace && !!platform.play?.workspace

  const setWsPlay = (convId: string, fn: (p: PlayState | undefined) => PlayState, quiet = false): void => {
    const before = find(convId)?.wsPlay
    const after = keepNoteEntry(before, fn(before))
    updateConv(convId, (c) => ({ ...c, wsPlay: after }))
    if (!quiet) notePlayChange(convId, before, after)
  }

  /** 作業場所そのもの（取り込んだあと）を動かして、開く。もう動いていれば、開くだけ。初めての作業場所では、同意を待つ（画面のカード） */
  async function startWorkspacePlay(convId: string, noteEntry?: string): Promise<void> {
    const conv = find(convId)
    const ws = platform.play?.workspace
    if (!conv?.workspace || !platform.play || !ws) return
    if (noteEntry && conv.wsPlay) setWsPlay(convId, (p) => ({ ...p!, noteEntry }), true)
    const note = noteEntry ? { noteEntry } : {}
    const before = conv.wsPlay
    if (before?.status === 'starting') return
    if (before?.status === 'running' && before.id) {
      await platform.play.open(before.id, playHow()).catch(() => undefined)
      return
    }
    const allowed = await playAllowed(convId, `ws/${convId}`)
    if (allowed === 'busy' || playActive(find(convId)?.wsPlay)) return
    if (!allowed) {
      setWsPlay(convId, () => ({ status: 'consent', ...note }))
      return
    }
    setWsPlay(convId, () => ({ status: 'starting', ...note }))
    try {
      const view = await ws.start(convId, workspaceBaseRun(conv), playHow())
      setWsPlay(convId, (p) => fromView(view, p))
      if (view.running) watchPlayWith(`ws/${convId}`, view.id, () => find(convId)?.wsPlay, (fn) => setWsPlay(convId, fn))
    } catch (err) {
      // 0.6.17：会話に残っていた「許してある」の控えが古かった：読み直して、同意のカードで聞く
      if (errorText(err) === 'play_needs_consent') {
        await syncWorkspace(convId, false)
        setWsPlay(convId, () => ({ status: 'consent', ...note }))
        return
      }
      setWsPlay(convId, () => ({ status: 'failed', error: errorText(err) }))
    }
  }

  async function stopWorkspacePlay(convId: string): Promise<void> {
    const play = find(convId)?.wsPlay
    if (!play?.id || !playActive(play) || !platform.play) {
      if (play?.status === 'consent') setWsPlay(convId, (p) => ({ ...p!, status: 'stopped' }), true)
      return
    }
    await platform.play.stop(play.id).catch(() => undefined)
    setWsPlay(convId, (p) => ({ ...p!, status: 'stopped' }), true)
  }

  /** 作業場所の、書き換わった台本を、人が確かめた。いまの中身を OK として覚えて、秘密を渡して動かし直す */
  async function workspacePlayWithSecrets(convId: string): Promise<void> {
    const conv = find(convId)
    const base = conv ? workspaceBaseRun(conv) : undefined
    if (!conv?.wsPlay?.secretsHeld?.length || !base || !platform.play?.workspace) return
    try {
      await platform.play.workspace.approve(convId, base)
    } catch (err) {
      setWsPlay(convId, (p) => ({ ...p!, status: 'failed', error: errorText(err) }))
      return
    }
    await stopWorkspacePlay(convId)
    await startWorkspacePlay(convId)
  }

  /**
   * 0.6.17：巻き戻し。その発言のあとを「戻したもの」として畳み（消さない）、残っている作業用のコピーのファイルを、その時点に戻す。
   * until があれば、その発言の手前までを畳む（チャットの「戻して」：その発言と返事は残す）。
   * 取り込んだ実行のファイルは戻さない（取り込みの「取り消す」を使う）
   */
  async function rewindTo(convId: string, entryId: string, until?: string): Promise<{ ok: true; folded: number; files: number; integrated: number } | { ok: false; reason: string }> {
    const conv = find(convId)
    if (!conv) return { ok: false, reason: 'not_found' }
    // ボタンからは、動いている実行があるときは戻さない（チャットの「戻して」は、返事の途中なので、until で今の発言を外す）
    if (!until && (controllers.has(convId) || openRun(conv))) return { ok: false, reason: 'busy' }
    const range = rewindRange(conv, entryId, until)
    if (!range) return { ok: false, reason: 'nothing' }
    const live = range.runIds.filter((id) => !range.integrated.includes(id))
    let items: RewindItem[] = []
    if (live.length > 0 && platform.agents?.rewind) {
      try {
        items = await platform.agents.rewind(convId, live, range.at)
      } catch (err) {
        return { ok: false, reason: errorText(err) }
      }
    }
    const id = newId()
    const now = find(convId) ?? conv
    // 戻した作業の、CLI の会話の続きを外す（CLI は、畳んだやり取りも覚えているため。次の回は、新しく始める）
    const sessions: { runId: string; taskId: string; sessionId: string }[] = []
    for (const item of items) {
      const s = now.runs.find((r) => r.id === item.runId)?.board?.find((b) => b.agent?.key === item.taskId)
      if (s?.agent?.sessionId) sessions.push({ runId: item.runId, taskId: s.taskId, sessionId: s.agent.sessionId })
    }
    const folded = new Set(range.after.map((e) => e.id))
    const cleared = (runId: string, taskId: string): boolean => sessions.some((x) => x.runId === runId && x.taskId === taskId)
    updateConv(convId, (c) => ({
      ...c,
      entries: c.entries.map((e) => (folded.has(e.id) ? { ...e, rewound: id } : e)),
      runs: c.runs.map((r) =>
        sessions.some((x) => x.runId === r.id)
          ? { ...r, board: r.board?.map((s) => (s.agent && cleared(r.id, s.taskId) ? { ...s, agent: { ...s.agent, sessionId: undefined } } : s)) }
          : r,
      ),
      rewinds: [...(c.rewinds ?? []), newRewind(id, entryId, range.at, items, sessions, range.integrated, folded.size)].slice(-50),
    }))
    applyRewindStats(convId, items)
    return { ok: true, folded: folded.size, files: items.length, integrated: range.integrated.length }
  }

  /** 0.6.17：戻した（戻すのをやめた）作業の、カードの差分の大きさ（〇件のファイル）を直す。ブランチも、その時点に戻るため */
  function applyRewindStats(convId: string, items: RewindItem[] | void): void {
    const withStat = (items ?? []).filter((i) => i.stat)
    if (withStat.length === 0) return
    updateConv(convId, (c) => ({
      ...c,
      runs: c.runs.map((r) => {
        const mine = withStat.filter((i) => i.runId === r.id)
        if (mine.length === 0) return r
        return {
          ...r,
          board: r.board?.map((s) => {
            const stat = mine.find((i) => s.agent?.key === i.taskId)?.stat
            return stat && s.agent ? { ...s, agent: { ...s.agent, files: stat.files, additions: stat.additions, deletions: stat.deletions } } : s
          }),
        }
      }),
    }))
  }

  /** 0.6.17：戻すのをやめる（畳んだ発言を戻し、ファイルを、戻す前に控えた状態に戻す）。いちばん新しい巻き戻しだけ */
  async function undoRewind(convId: string, rewindId?: string, viaChat = false): Promise<{ ok: true; folded: number } | { ok: false; reason: string }> {
    const conv = find(convId)
    const rw = conv && (rewindId ? conv.rewinds?.find((r) => r.id === rewindId) : latestRewind(conv))
    if (!conv || !rw || rw.undone) return { ok: false, reason: 'nothing' }
    const block = undoBlock(conv, rw.id)
    if (block) return { ok: false, reason: block }
    if (!viaChat && (controllers.has(convId) || openRun(conv))) return { ok: false, reason: 'busy' }
    let back: RewindItem[] | void = undefined
    if (rw.items.length > 0 && platform.agents?.unrewind) {
      try {
        back = await platform.agents.unrewind(convId, rw.items)
      } catch (err) {
        return { ok: false, reason: errorText(err) }
      }
    }
    const restore = (runId: string, taskId: string): string | undefined => rw.sessions.find((x) => x.runId === runId && x.taskId === taskId)?.sessionId
    updateConv(convId, (c) => ({
      ...c,
      entries: c.entries.map((e) => {
        if (e.rewound !== rw.id) return e
        const { rewound: _gone, ...rest } = e
        return rest
      }),
      runs: c.runs.map((r) =>
        rw.sessions.some((x) => x.runId === r.id)
          ? { ...r, board: r.board?.map((s) => (s.agent && !s.agent.sessionId && restore(r.id, s.taskId) ? { ...s, agent: { ...s.agent, sessionId: restore(r.id, s.taskId) } } : s)) }
          : r,
      ),
      rewinds: (c.rewinds ?? []).map((r) => (r.id === rw.id ? { ...r, undone: true } : r)),
    }))
    applyRewindStats(convId, back)
    return { ok: true, folded: rw.folded }
  }

  /** 0.6.17：作業ごとの巻き戻し（作業のカードから）。その作業の作業用のコピーだけを、その控えに戻す（会話は畳まない） */
  async function rewindTask(convId: string, runId: string, taskId: string, seq: number): Promise<void> {
    const s = find(convId)?.runs.find((r) => r.id === runId)?.board?.find((b) => b.taskId === taskId)
    if (!s?.agent || !platform.agents?.rewindTask || typeof seq !== 'number') return
    const set = (fn: (a: TaskAgentInfo) => TaskAgentInfo): void =>
      updateRun(convId, runId, (r) => ({ ...r, board: r.board?.map((b) => (b.taskId === taskId && b.agent ? { ...b, agent: fn(b.agent) } : b)) }))
    try {
      const item = await platform.agents.rewindTask(convId, runId, s.agent.key, seq)
      const sessionId = s.agent.sessionId
      set((a) => ({ ...a, sessionId: undefined, rewound: { to: item.to, undo: item.undo, at: Date.now(), ...(sessionId ? { sessionId } : {}) } }))
      applyRewindStats(convId, [item])
    } catch (err) {
      set((a) => ({ ...a, rewound: { ...(a.rewound ?? { to: seq, undo: 0, at: Date.now() }), error: errorText(err) } }))
    }
  }

  /** 0.6.17：作業ごとの巻き戻しを、やめる */
  async function rewindTaskUndo(convId: string, runId: string, taskId: string): Promise<void> {
    const s = find(convId)?.runs.find((r) => r.id === runId)?.board?.find((b) => b.taskId === taskId)
    const rw = s?.agent?.rewound
    if (!s?.agent || !rw || !rw.undo || !platform.agents?.unrewind) return
    const set = (fn: (a: TaskAgentInfo) => TaskAgentInfo): void =>
      updateRun(convId, runId, (r) => ({ ...r, board: r.board?.map((b) => (b.taskId === taskId && b.agent ? { ...b, agent: fn(b.agent) } : b)) }))
    try {
      const back = await platform.agents.unrewind(convId, [{ runId, taskId: s.agent.key, to: rw.to, undo: rw.undo }])
      set((a) => {
        const { rewound: _gone, ...rest } = a
        return { ...rest, ...(rw.sessionId && !a.sessionId ? { sessionId: rw.sessionId } : {}) }
      })
      applyRewindStats(convId, back)
    } catch (err) {
      set((a) => ({ ...a, rewound: { ...rw, error: errorText(err) } }))
    }
  }

  /** 0.6.17：言葉で開くターミナル（手順4で中身を作る） */
  /** 0.6.17：言葉で「ターミナル開いて」。PC の画面にターミナルを開く（中の出力は、AI に見せない） */
  async function openTerminalByChat(convId: string, choice: OpenChoice, where: string): Promise<OpenOutcome> {
    const open = platform.play?.workspace?.terminal
    if (!open) return { content: `ターミナルは、PC のアプリでだけ開けます。開くもの：${where}`, isError: true, note: { action: 'terminal', state: 'failed', where, reason: 'unsupported' } }
    try {
      const dir = await open(convId, choice.runId, choice.key)
      return {
        content: `ターミナルを開きました：${dir}。ターミナルは人のためのもので、その出力は AI には見えません（人が「会話に貼る」を押したときだけ、会話に入ります）。`,
        note: { action: 'terminal', state: 'opened', where: dir },
      }
    } catch (err) {
      const reason = errorText(err)
      return { content: `ターミナルを開けませんでした（${reason}）。開くもの：${where}`, isError: true, note: { action: 'terminal', state: 'failed', where, reason } }
    }
  }

  /** 0.6.18：止めたものが、本当に止まったか（動かしている側に聞く。まだ動いていれば、もう一度止める） */
  async function confirmStopped(id: string | undefined): Promise<boolean> {
    const play = platform.play
    if (!id || !play) return true
    for (let i = 0; i < 3; i++) {
      const view = await play.status(id).catch(() => null)
      if (!view?.running) return true
      await play.stop(id).catch(() => undefined)
      await new Promise((r) => setTimeout(r, 300))
    }
    const view = await play.status(id).catch(() => null)
    return !view?.running
  }

  /** 止めたつもりで「止まった」と書いた記録を、動いている、に戻す（本当の様子に合わせる） */
  function markStillRunning(convId: string, c: OpenChoice): void {
    if (c.runId && c.key) setPlay(convId, c.runId, c.key, (p) => ({ ...p!, status: 'running' }), true)
    else setWsPlay(convId, (p) => ({ ...p!, status: 'running' }), true)
  }

  /**
   * 0.6.18（ISSUES 348）：その発言の言い分（止めた・開いた・戻した・ターミナル・フォルダ）を、本当の様子で確かめる。
   * 食い違えば、発言の下に1行を足して、その1行を返す（同じ食い違いは2回出さない）
   */
  async function checkEntryClaims(convId: string, entryId: string): Promise<OpenNote[]> {
    const conv = find(convId)
    const entry = conv?.entries.find((e) => e.id === entryId)
    if (!conv || !entry || entry.seatId === null || !openable(conv)) return []
    const kinds = claimsOf(entry.content)
    if (kinds.length === 0) return []
    const runningPlays = activePlays(conv)
    const consent = conv.wsPlay?.status === 'consent' || conv.runs.some((r) => Object.values(r.play ?? {}).some((p) => p.status === 'consent'))
    const terminals = kinds.includes('terminal') ? await platform.play?.workspace?.terminals?.(convId).catch(() => undefined) : undefined
    const last = conv.rewinds?.at(-1)
    const found = checkClaims(kinds, {
      active: runningPlays.map((c) => choiceLabel(conv, c)),
      consent,
      ...(terminals !== undefined ? { terminals } : {}),
      rewind: !last ? 'none' : last.undone ? 'undone' : 'active',
      notes: (find(convId)?.entries.find((e) => e.id === entryId)?.openNotes ?? []) as OpenNote[],
    })
    const added: OpenNote[] = []
    for (const m of found) {
      const now = find(convId)?.entries.find((e) => e.id === entryId)?.openNotes as OpenNote[] | undefined
      if (alreadyNoted(now, m.kind)) continue
      const note = mismatchNote(m)
      addOpenNote(convId, entryId, note)
      added.push(note)
    }
    return added
  }

  /** 発言の下に、言葉で開いた1行を足す（その発言が無ければ、足さない） */
  function addOpenNote(convId: string, entryId: string | undefined, note: OpenNote): void {
    if (!entryId) return
    updateConv(convId, (c) => ({ ...c, entries: c.entries.map((e) => (e.id === entryId ? { ...e, openNotes: [...(e.openNotes ?? []), note].slice(-10) } : e)) }))
  }

  /**
   * 言葉で開く・止める。AI の道具（API キーの席）・中継の道具（契約の CLI の席・エージェント）・マネージャーの計画から呼ぶ。
   * 開けるのは、この会話の作業場所と、いちばん新しい実行の成果だけ。返すのは、AI に返す文と、チャットの1行。
   * file（0.6.16）は、開く1つのファイル（場所の中の相対パス。「?」は候補の一覧）
   */
  async function openByChat(convId: string, action: OpenAction, target: string | undefined, entryId?: string, file?: string): Promise<OpenOutcome> {
    const conv = find(convId)
    const done = (out: OpenOutcome): OpenOutcome => {
      if (out.note) addOpenNote(convId, entryId, out.note)
      return out
    }
    // 0.6.17：「さっきの所まで戻して」「戻すのをやめて」（target は、さかのぼる依頼の数）
    if (conv && action === 'rewind') {
      const turns = Number.parseInt(target ?? '1', 10)
      const pick = chatRewindTarget(conv, entryId, Number.isFinite(turns) ? turns : 1)
      if (!pick) return done({ content: '戻せる所がありません（さかのぼれる、前の依頼がありません）。', isError: true, note: { action, state: 'failed', reason: 'rewind_nothing' } })
      const out = await rewindTo(convId, pick.entryId, pick.until)
      if (!out.ok) return done({ content: `戻せませんでした（${out.reason}）。`, isError: true, note: { action, state: 'failed', reason: out.reason } })
      const files = out.files > 0 ? `作業用のコピー ${out.files} 個のファイルも、その時点に戻しました。` : ''
      const merged = out.integrated > 0 ? '取り込んだ作業のファイルは戻していません（取り込みの「取り消す」を使います）。' : ''
      return done({ content: `戻しました。そのあとの ${out.folded} 件の発言を「戻したもの」として畳みました（消していません）。${files}${merged}「戻すのをやめて」と頼むと、元に戻せます。`, note: { action, state: 'done', count: out.folded, files: out.files } })
    }
    if (conv && action === 'unrewind') {
      const out = await undoRewind(convId, undefined, true)
      if (!out.ok) {
        const why = out.reason === 'after_work' ? '戻したあとで、エージェントの作業が動いたため' : out.reason === 'nothing' ? '戻したものがありません' : out.reason
        return done({ content: `戻すのをやめられませんでした（${why}）。`, isError: true, note: { action, state: 'failed', reason: out.reason } })
      }
      return done({ content: `戻すのをやめました。畳んでいた ${out.folded} 件の発言と、ファイルを、元に戻しました。`, note: { action, state: 'done', count: out.folded } })
    }
    if (!conv || !openable(conv) || !platform.play) {
      return done({ content: 'この会話には、開ける作業場所がありません（作業場所を選んだ会話の、PC のアプリだけで使えます）。', isError: true, note: { action, state: 'failed', reason: 'no_workspace' } })
    }
    if (action === 'stop') {
      const running = activePlays(conv)
      const want = target?.trim()
      // 0.6.17：どれを止めるか分からない（2つ以上動いていて、名前が無い）ときは、候補を出して聞く。「all」は全部
      if (!want && running.length > 1) {
        return done({ content: `どれを止めるか決められません。人に、次のどれを止めるか聞いてください（決まったら、target にその名前を入れて、もう一度呼びます。全部なら "${STOP_ALL}"）。\n${choicesText(conv, running)}`, note: { action, state: 'ask' } })
      }
      const picked = !want || want === STOP_ALL ? running : running.filter((c) => c.id === want || c.key === want)
      if (picked.length === 0) return done({ content: want && running.length > 0 ? `「${want}」は、動いているものにありません。動いているもの：\n${choicesText(conv, running)}` : '動いているものはありません。', note: { action, state: 'stopped', reason: 'none' } })
      const ids = picked.map((c) => (c.runId && c.key ? conv.runs.find((r) => r.id === c.runId)?.play?.[c.key]?.id : conv.wsPlay?.id))
      for (const c of picked) {
        if (c.runId && c.key) await stopPlay(convId, c.runId, c.key)
        else await stopWorkspacePlay(convId)
      }
      // 0.6.18：止めたあと、本当に止まったかを、動かしている側（Rust）に聞いて確かめる。まだ動いていれば、もう一度止めて、だめなら、そう答える
      const still: OpenChoice[] = []
      for (const [i, c] of picked.entries()) if (!(await confirmStopped(ids[i]))) still.push(c)
      const where = picked.filter((c) => !still.includes(c)).map((c) => choiceLabel(conv, c)).join('、')
      if (still.length > 0) {
        for (const c of still) markStillRunning(convId, c)
        const left = still.map((c) => choiceLabel(conv, c)).join('、')
        return done({ content: `止めようとしましたが、まだ動いています：${left}。人に、そう伝えてください（開いた窓を閉じても止まります）。`, isError: true, note: { action, state: 'mismatch', where: left } })
      }
      return done({ content: `止めました：${where}`, note: { action, state: 'stopped', where } })
    }
    const pick = pickChoice(conv, target)
    if (!pick.ok) {
      if (pick.reason === 'none') return done({ content: '開けるものがありません。', isError: true, note: { action, state: 'failed', reason: 'nothing' } })
      const list = choicesText(conv, pick.choices)
      const head = pick.reason === 'ask' ? 'どれを開くか決められません。' : `「${target ?? ''}」は、開ける候補にありません。`
      return done({ content: `${head}人に、次のどれを開くか聞いてください（決まったら、target にその名前を入れて、もう一度呼びます）。\n${list}`, note: { action, state: 'ask' } })
    }
    const choice = pick.choice
    const where = choiceLabel(conv, choice)
    if (action === 'open') return done(await openThing(convId, choice, where, file, entryId))
    if (action === 'terminal') return done(await openTerminalByChat(convId, choice, where))
    if (action !== 'folder' && action !== 'vscode') return done({ content: TOOL_UNKNOWN_NOTE, isError: true })
    // フォルダ・VS Code（開く場所は、Rust が、この会話の作業場所か、この会話の実行の作業用のコピーだけに絞る）
    try {
      const path = await platform.play.workspace!.openIn(convId, choice.runId, choice.key, action)
      const label = action === 'folder' ? 'フォルダを開きました' : 'VS Code で開きました'
      return done({ content: `${label}：${path}`, note: { action, state: 'opened', where: path } })
    } catch (err) {
      const reason = errorText(err)
      return done({ content: `開けませんでした（${reason}）。開くもの：${where}`, isError: true, note: { action, state: 'failed', where, reason } })
    }
  }

  /**
   * 0.6.16：「開く」。Web のもの（index.html・開発サーバーの台本）は、今までどおり、アプリの別の窓。
   * 1つのファイル（画像・3D・PDF・動画・Markdown など）は、この PC の既定のアプリ。決められないときは、候補（ファイルと、フォルダで開く）を返して、人に聞かせる
   */
  async function openThing(convId: string, choice: OpenChoice, where: string, file: string | undefined, entryId?: string): Promise<OpenOutcome> {
    const ws = platform.play?.workspace
    const { runId, key } = choice
    const web = async (): Promise<OpenOutcome> => {
      if (runId && key) {
        await startPlay(convId, runId, key, entryId)
        const run = find(convId)?.runs.find((r) => r.id === runId)
        // 0.6.17：満たしていない条件があるまま開いたことは、箱ではなく、返事と1行で知らせる
        return playOutcome(where, run?.play?.[key], undefined, !!run && playUnmet(run))
      }
      await startWorkspacePlay(convId, entryId)
      return playOutcome(where, find(convId)?.wsPlay)
    }
    const look = async (): Promise<OpenProbe | undefined> => (ws?.probe ? ws.probe(convId, runId, key).catch(() => undefined) : undefined)
    const openFile = async (path: string): Promise<OpenOutcome> => {
      if (!ws?.openFile) return fileOutcome(where, path, { ok: false, reason: 'open_failed' })
      try {
        return fileOutcome(where, path, { ok: true, path: await ws.openFile(convId, runId, key, path) })
      } catch (err) {
        return fileOutcome(where, path, { ok: false, reason: errorText(err) })
      }
    }
    const ask = (seen: OpenProbe | undefined, head: string): OpenOutcome => ({ content: fileChoicesText(where, seen, head), note: { action: 'open', state: 'ask', where } })
    if (file === '?') return ask(await look(), '')
    if (file && !isWebFile(file)) return openFile(file)
    // 見立てられない（前の版の窓口・読めなかった）ときは、今までどおり、Web のものとして開く（開けなければ、その理由を返す）
    const seen = await look()
    if (!seen) return web()
    if (seen.web) return web()
    if (file) return ask(seen, `「${file}」は Web のページですが、この場所では動かせません。`)
    if (!seen.engine && seen.files.length === 1) return openFile(seen.files[0].path)
    return ask(seen, seen.files.length === 0 && !seen.engine ? '開けるもの（Web のもの・既定のアプリで開けるファイル）が見つかりません。' : 'どれを開くか決められません。')
  }

  /** 中継の道具の呼び出しに答える。発言の1行は、その会話でいま書いている発言（契約の CLI の席・エージェント）に足す */
  async function answerOpenTool(reqId: unknown, convId: unknown, action: unknown, target: unknown, file?: unknown): Promise<void> {
    const answer = platform.play?.workspace?.answer
    if (typeof reqId !== 'string' || !answer) return
    const path = action === 'open' ? fileArg(file) : undefined
    if (typeof convId !== 'string' || !isOpenAction(action) || path === false) {
      await answer(reqId, 'Refused: unknown request.', true).catch(() => undefined)
      return
    }
    const writing = [...(find(convId)?.entries ?? [])].reverse().find((e) => e.status === 'streaming' && e.seatId !== null)
    const out: OpenOutcome = await openByChat(convId, action, typeof target === 'string' ? target : undefined, writing?.id, path).catch((err: unknown) => ({ content: errorText(err), isError: true }))
    await answer(reqId, out.content, out.isError === true).catch(() => undefined)
  }

  /** 0.6.40：ほかの AI から操作する MCP の道具に答える（送る・止めるは、画面から押したのと同じ仕組み） */
  async function answerControl(reqId: unknown, tool: unknown, args: unknown): Promise<void> {
    const answer = platform.control?.answer
    if (typeof reqId !== 'string' || !answer) return
    const ports: ControlPorts = {
      conversations: () => state.conversations,
      busy: (id) => controllers.has(id) || preparing.has(id) || talks.has(id),
      newId,
      create: (id, title) => {
        newConversation(id)
        if (title) updateConv(id, (c) => ({ ...c, title }))
      },
      blocker: (id) => {
        const conv = find(id)
        return conv ? sendBlocker(conv, state.keys, state.models) : 'unknown conversation'
      },
      send: (id, text) => void send(id, text),
      queue: (id, text) => queueAdd(id, text),
      stop: (id) => stop(id),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    }
    const args1 = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
    const out = await runControl(String(tool), args1, ports).catch((err: unknown) => ({ content: errorText(err), isError: true }))
    await answer(reqId, out.content, out.isError === true).catch(() => undefined)
  }

  /** その実行で動いているものを、全部止める（差し戻す前・作業用のコピーを片付ける前） */
  async function stopPlays(convId: string, runId: string): Promise<void> {
    const plays = find(convId)?.runs.find((r) => r.id === runId)?.play ?? {}
    await Promise.all(Object.entries(plays).filter(([, p]) => playActive(p)).map(([key]) => stopPlay(convId, runId, key)))
  }

  /**
   * 開いて見て、直してほしいことを添えて、その作業を差し戻す（人の差し戻し）。取り込む前の、終わった実行だけ。
   * 作業者に、人の意見を渡して、やり直させる（ほかの作業は、そのまま）。終わったら、いつもどおり確かめる（開くのは、また頼まれたとき）
   */
  async function sendBack(convId: string, runId: string, taskId: string, notes: string): Promise<void> {
    const conv = find(convId)
    const run = conv?.runs.find((r) => r.id === runId)
    const target = run?.board?.find((s) => s.taskId === taskId)
    if (!conv || !run?.plan || !run.board || !target || !canSendBack(run, target) || typeof notes !== 'string') return
    if (blockSendBack(conv, runId, taskId)) return
    await stopPlays(convId, runId)
    const now = find(convId)?.runs.find((r) => r.id === runId)
    if (!now?.plan || !now.board || now.status !== 'completed' || controllers.has(convId)) {
      noteSendBackBlock(convId, runId, taskId, now?.status !== 'completed' ? 'stopped' : 'busy')
      return
    }
    const board = now.board.map((s) =>
      s.taskId === taskId
        ? { ...s, status: 'rejected' as const, rejects: s.rejects + 1, humanRejects: (s.humanRejects ?? 0) + 1, reason: humanRejectReason(notes.slice(0, 4000)), forced: undefined, acceptedUnverified: undefined, checkpoint: undefined, error: undefined, sendBackBlocked: undefined }
        : s,
    )
    setRunStatus(convId, runId, 'running', { board })
    await execute(convId, runId, now.plan, board)
  }

  /** 差し戻しを、いま始められない理由（取り込み・PR の途中、ほかの実行や呼び出しが動いている）。始められるなら undefined */
  const sendBackBusy = (conv: Conversation, runId: string): SendBackBlock | undefined =>
    settling.has(runId) ? 'settling' : controllers.has(conv.id) ? 'busy' : conv.runs.some((r) => isRunOpen(r.status)) ? 'open' : undefined

  /** 0.6.6（ISSUES 286）：始められない理由を、作業の記録に残す（カードに出す。開発者の道具の画面にも書く） */
  function noteSendBackBlock(convId: string, runId: string, taskId: string, reason: SendBackBlock): void {
    const conv = find(convId)
    const open = conv?.runs.filter((r) => isRunOpen(r.status)).map((r) => `${r.id.slice(0, 8)}:${r.status}`) ?? []
    console.warn(`[maic] send back blocked: ${reason}`, { runId, taskId, settling: [...settling], controller: controllers.has(convId), open })
    updateRun(convId, runId, (r) => ({ ...r, board: r.board?.map((s) => (s.taskId === taskId ? { ...s, sendBackBlocked: { reason, at: Date.now() } } : s)) }))
  }

  /** 始められないなら、理由を残して true */
  function blockSendBack(conv: Conversation, runId: string, taskId: string): boolean {
    const reason = sendBackBusy(conv, runId)
    if (reason) noteSendBackBlock(conv.id, runId, taskId, reason)
    return reason !== undefined
  }

  /** 0.6.0（C）：差分の行に、コメントを付ける・送る前の下書きを外す。取り込む前の、終わった実行だけ */
  function commentDiff(convId: string, runId: string, taskId: string, add: unknown, remove: unknown): void {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    const target = run?.board?.find((s) => s.taskId === taskId)
    if (!run || !target?.agent || !canSendBack(run, target)) return
    let comments = target.comments ?? []
    if (typeof remove === 'string') comments = comments.filter((c) => c.id !== remove || c.sent !== undefined)
    if (add !== undefined) {
      const comment = cleanComment(add, newId())
      if (!comment || comments.filter((c) => c.sent === undefined).length >= MAX_COMMENTS) return
      comments = [...comments, comment]
    }
    updateRun(convId, runId, (r) => ({ ...r, board: r.board?.map((s) => (s.taskId === taskId ? { ...s, comments } : s)) }))
  }

  /** 0.6.0（C）：下書きのコメントを付けて、差し戻す（コメントは、その作業の完成の条件にも足す。確認で、コメントごとに直ったかが分かる） */
  async function sendBackComments(convId: string, runId: string, taskId: string): Promise<void> {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    const target = run?.board?.find((s) => s.taskId === taskId)
    if (!run?.plan || !target || !canSendBack(run, target)) return
    // 0.6.5（通しの試し）：差し戻しを始められないときは、コメントを「送った」にしない（前は、送った印だけが付き、
    // 差し戻しは始まらず、下書きにも戻せなかった）
    if (blockSendBack(find(convId)!, runId, taskId)) return
    const out = sendComments(run.plan, target)
    if (!out) return
    updateRun(convId, runId, (r) => ({ ...r, plan: out.plan, board: r.board?.map((s) => (s.taskId === taskId ? { ...s, comments: out.comments } : s)) }))
    await sendBack(convId, runId, taskId, out.note)
  }

  /** 0.6.0（E）：人が公式のアプリで直した変更を、読み直す（その作業のブランチにコミットして、差分とテストを取り直す） */
  async function rereadTask(convId: string, runId: string, taskId: string): Promise<void> {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    const target = run?.board?.find((s) => s.taskId === taskId)
    if (!run || !target?.agent || !canSendBack(run, target) || !platform.agents?.reread || controllers.has(convId)) return
    let out: RereadOutcome
    try {
      out = await platform.agents.reread(convId, runId, target.agent.key)
    } catch (e) {
      updateRun(convId, runId, (r) => ({ ...r, board: r.board?.map((s) => (s.taskId === taskId ? { ...s, error: String(e).slice(0, 300) } : s)) }))
      return
    }
    const test = out.test ? { command: out.test.command, passed: out.test.passed, timedOut: out.test.timedOut, output: out.test.output } : undefined
    updateRun(convId, runId, (r) => ({
      ...r,
      board: r.board?.map((s) =>
        s.taskId === taskId && s.agent
          ? {
              ...s,
              error: undefined,
              agent: {
                ...s.agent,
                files: out.files,
                additions: out.additions,
                deletions: out.deletions,
                ...(test ? { test } : {}),
                ...(out.changed ? { humanEdits: (s.agent.humanEdits ?? 0) + 1 } : {}),
              },
            }
          : s,
      ),
    }))
  }

  // ---- 0.6.0（A）：席に話しかける・全体で、マネージャーと話す ----

  /** 全体のタブで、マネージャーと話している最中の呼び出し（会話ごとに1つ。止めるで、止まる） */
  const talks = new Map<string, AbortController>()
  /** 0.6.65：マネージャーが別の話を考えているあいだに届いた話しかけ（順に渡す） */
  const talkWaiting = new Map<string, string[]>()

  /** 話しかけの記録を足す（全体の記録に入り、to があれば、その席のタブにも出る）。id を返す */
  function talkRecord(convId: string, runId: string, content: string, fields: Partial<Entry>, speaker?: { seatId: string | null; name: string }): string {
    const entry: Entry = {
      id: newId(),
      runId,
      seatId: speaker?.seatId ?? null,
      speakerName: speaker?.name ?? actor?.name ?? t.userName,
      kind: 'message',
      status: 'done',
      content,
      createdAt: Date.now(),
      ...fields,
    }
    updateConv(convId, (c) => ({ ...c, entries: [...c.entries, entry] }))
    return entry.id
  }

  /** 前に残した話しかけの記録の、届け方（と、どの実行のものか）を変える */
  const redeliver = (convId: string, entryId: string, delivery: Delivery, runId?: string): void =>
    updateConv(convId, (c) => ({ ...c, entries: c.entries.map((e) => (e.id === entryId ? { ...e, delivery, ...(runId ? { runId } : {}) } : e)) }))

  /** その席の作業のうち、話しかけを渡せるもの（まだ終わっていない作業。動いているものを先に） */
  function liveTask(run: RunRecord, seatId: string): TaskState | undefined {
    const mine = new Set((run.plan?.tasks ?? []).filter((x) => x.seatId === seatId && !x.fix).map((x) => x.id))
    const states = (run.board ?? []).filter((s) => mine.has(s.taskId))
    for (const status of ['working', 'rejected', 'waiting'] as const) {
      const found = states.find((s) => s.status === status)
      if (found) return found
    }
    return undefined
  }

  /** 0.6.35：人がターミナルで引き継げるエージェント（対話で、同じ会話の続きを開ける CLI） */
  const HANDOVER_KINDS: readonly AgentKind[] = ['claude', 'codex']

  /**
   * 0.6.35：人が、その席の作業者（Claude Code・Codex CLI）の会話を、アプリの中のターミナルで引き継ぐ。
   * 動いている作業者を止めて（「今すぐ割り込む」と同じ）、エンジンが、止まったところでターミナルを開き、「AI に戻す」まで待つ。
   * この PC の画面からだけ（スマホ・チームのサーバーから通すコマンドの表には、入れない。チームのエンジンからのもの＝actor つきも、断る）
   */
  async function handoverSeat(convId: string, seatId: string): Promise<void> {
    const conv = find(convId)
    const seat = conv?.seats.find((s) => s.id === seatId)
    const kind = seat && isAgentSeat(seat) ? agentKindOf(seat) : undefined
    if (!conv || !seat || actor || !kind || !HANDOVER_KINDS.includes(kind) || !platform.play?.workspace?.handover) return
    const running = conv.runs.find((r) => r.status === 'running' && r.plan && r.board)
    const target = running ? liveTask(running, seatId) : undefined
    const key = target?.agent?.key
    const box = running ? inboxes.get(running.id) : undefined
    if (!running || !target || target.status !== 'working' || !key || target.handover || !box) return
    box.queue.push({ taskId: target.taskId, action: 'handover' })
    for (const wake of box.wake.splice(0)) wake()
    await platform.agents?.stopTask?.(running.id, key).catch(() => false)
  }

  /** 0.6.35：人が引き継いでいる作業（その席の、動いている実行の中の） */
  function handedOver(conv: Conversation, seatId: string): { run: RunRecord; task: TaskState } | undefined {
    const running = conv.runs.find((r) => r.status === 'running' && r.plan && r.board)
    const task = running ? liveTask(running, seatId) : undefined
    return running && task?.handover ? { run: running, task } : undefined
  }

  /** 0.6.35：「AI に戻す」。人が添えた一言を、続きの指示に入れて、画面なしの再開に戻す */
  function handbackSeat(convId: string, seatId: string, text: unknown): void {
    const conv = find(convId)
    const found = conv && !actor ? handedOver(conv, seatId) : undefined
    const box = found ? inboxes.get(found.run.id) : undefined
    if (!found || !box) return
    box.queue.push({ taskId: found.task.taskId, action: 'handback', text: typeof text === 'string' ? text.trim().slice(0, 4000) : '' })
    for (const wake of box.wake.splice(0)) wake()
  }

  /** 0.6.35：引き継ぎ中に、ターミナルを閉じてしまったとき、もう一度開く（同じ会話の続き） */
  async function reopenHandover(convId: string, seatId: string): Promise<void> {
    const conv = find(convId)
    const found = conv && !actor ? handedOver(conv, seatId) : undefined
    const agent = found?.task.agent
    if (!found || !agent?.key || !HANDOVER_KINDS.includes(agent.kind) || !platform.play?.workspace?.handover) return
    await platform.play.workspace.handover(convId, found.run.id, agent.key, agent.kind, agent.sessionId).catch(() => undefined)
  }

  /** 作業のあとで渡す話しかけ（差し戻しの理由として渡す） */
  const directAfterNote = (texts: string[]): string =>
    `人（ユーザー）が、作業のあとで、あなたに直接、次のことを伝えました。これに沿って直してください。\n${texts.map((x) => `- ${x.replace(/\s+/g, ' ').trim()}`).join('\n')}`

  /**
   * 0.6.0（A）：席のタブから、その席の作業者に、直接話しかける。
   * - 動いている実行の中に、その席の作業があれば：Claude Code は公式の差し込み。ほかは、区切りで（「今すぐ割り込む」なら、止めて）続きとして渡す
   * - 終わって、取り込む前なら：同じ作業用のコピーと、同じセッションで、個別の直し（そのあと、いつもどおり確認する）
   * - 取り込んだあと（か、その席の作業が無い）なら：その席だけの、小さな実行（計画の承認は無い）
   * - 実行の途中で、その席の作業がいま無いときは、記録だけ残して、実行が終わったら渡す
   * entryId があれば、前に残した記録（held）を、いま渡す
   */
  async function messageSeat(convId: string, seatId: string, text: unknown, now: boolean, entryId?: string, speaker?: { seatId: string; name: string }): Promise<void> {
    const content = typeof text === 'string' ? text.trim().slice(0, 4000) : ''
    const conv = find(convId)
    const seat = conv?.seats.find((s) => s.id === seatId)
    if (!conv || !seat || !content || conv.mode.managerSeatId === seatId || resolveMode(conv.mode, conv.seats.length) !== 'manager') return
    const by = actor
    const place = (runId: string, delivery: Delivery): string => {
      if (entryId) {
        redeliver(convId, entryId, delivery, runId)
        return entryId
      }
      return talkRecord(convId, runId, content, { to: seatId, delivery }, speaker ?? (by ? { seatId: null, name: by.name } : undefined))
    }
    const running = conv.runs.find((r) => r.status === 'running' && r.plan && r.board)
    if (running) {
      const target = liveTask(running, seatId)
      const key = target?.agent?.key
      const working = target?.status === 'working' && !!key && isAgentSeat(seat)
      let delivered = false
      // Claude Code は、公式の差し込み（標準入力に、決まった形の1行を書く）。ほかは、区切りで
      if (target && working && !now && agentKindOf(seat) === 'claude' && platform.agents?.inject) {
        try {
          await platform.agents.inject(running.id, key!, content)
          delivered = true
        } catch {
          delivered = false
        }
      }
      const box = inboxes.get(running.id)
      if (!target || !box) {
        place(running.id, 'held')
        return
      }
      const interrupt = now && working && !delivered && !!platform.agents?.stopTask
      place(running.id, delivered ? 'injected' : interrupt ? 'interrupt' : 'boundary')
      box.queue.push({ taskId: target.taskId, action: 'message', text: content, ...(interrupt ? { now: true } : {}), ...(delivered ? { delivered: true } : {}) })
      for (const wake of box.wake.splice(0)) wake()
      if (interrupt) await platform.agents!.stopTask!(running.id, key!).catch(() => false)
      return
    }
    // 判断待ち・承認待ちの実行があるときは、それが終わってから渡す
    const open = openRun(conv)
    if (open || controllers.has(convId) || settling.size > 0) {
      const waitingRun = open ?? conv.runs[conv.runs.length - 1]
      if (waitingRun) place(waitingRun.id, 'held')
      return
    }
    // 終わって、取り込む前の、その席の作業：個別の直し（いちばん新しい実行だけ）
    const last = [...conv.runs].reverse().find((r) => r.mode === 'manager' && r.plan && r.board && !r.compare && !r.bench)
    const mine = new Set((last?.plan?.tasks ?? []).filter((x) => x.seatId === seatId && !x.fix).map((x) => x.id))
    const done = last ? [...(last.board ?? [])].reverse().find((s) => mine.has(s.taskId) && !!s.agent && canSendBack(last, s)) : undefined
    if (last && done) {
      place(last.id, 'fix')
      updateRun(convId, last.id, (r) => ({ ...r, board: r.board?.map((s) => (s.taskId === done.taskId ? { ...s, direct: [...(s.direct ?? []), content].slice(-20) } : s)) }))
      await sendBack(convId, last.id, done.taskId, directAfterNote([content]))
      return
    }
    // 取り込んだあと（か、その席の作業が無い）：その席だけの、小さな実行
    const plan: Plan = { tasks: [{ id: 'd1', seatId, instruction: content, doneCriteria: prompts.SOLO_DONE_CRITERIA, dependsOn: [] }] }
    if (sendBlocker(conv, state.keys, state.models) || planProblem(conv, plan)) {
      place(last?.id ?? conv.runs[conv.runs.length - 1]?.id ?? newId(), 'dropped')
      return
    }
    const runId = newId()
    const direct = conv.mode.direct === true
    const pending = unintegratedRun(conv)
    const run: RunRecord = {
      id: runId,
      mode: 'manager',
      status: 'running',
      startedAt: Date.now(),
      plannedCalls: direct ? { min: 1, max: 1 } : countManagerCalls(plan, conv.mode.maxRejects, 1),
      plan,
      board: initialBoard(plan),
      seatRun: seatId,
      ...(direct ? { direct: true } : {}),
      ...(by ? { by } : {}),
      ...(pending ? { unintegratedPrev: pending.id } : {}),
    }
    updateConv(convId, (c) => ({ ...c, runs: [...c.runs, run] }))
    place(runId, 'run')
    // 前に残した記録を、この実行の依頼にするときは、記録の並びを、実行のところへ移す
    if (entryId) updateConv(convId, (c) => ({ ...c, entries: [...c.entries.filter((e) => e.id !== entryId), ...c.entries.filter((e) => e.id === entryId)] }))
    await execute(convId, runId, plan)
  }

  /** 0.6.0（A）：実行が終わったら、途中で渡せなかった話しかけを、1つずつ渡す（渡すと、また実行が動き、終わったら、次を渡す） */
  async function flushHeld(convId: string): Promise<void> {
    const conv = find(convId)
    if (!conv || openRun(conv) || controllers.has(convId)) return
    // 作業ボードに残った、まだ渡していない話しかけ（確認の最中に届いたもの）
    for (const run of [...conv.runs].reverse()) {
      const left = (run.board ?? []).find((s) => (s.unheard?.length ?? 0) > 0 && canSendBack(run, s))
      if (left) {
        const texts = left.unheard ?? []
        updateRun(convId, run.id, (r) => ({ ...r, board: r.board?.map((s) => (s.taskId === left.taskId ? { ...s, unheard: undefined } : s)) }))
        await sendBack(convId, run.id, left.taskId, directAfterNote(texts))
        return
      }
    }
    const held = conv.entries.find((e) => e.to && e.delivery === 'held')
    if (held?.to) await messageSeat(convId, held.to, held.content, false, held.id)
  }

  // ---- 0.6.36：作業中の入力欄（終わったら送る・いま伝える） ----

  /** 「終わったら送る」に足す。いま送れる（動いているものが無い）なら、すぐ送る */
  function queueAdd(convId: string, text: unknown, now = false): void {
    const content = typeof text === 'string' ? text.trim().slice(0, 4000) : ''
    const conv = find(convId)
    if (!conv || !content || (conv.queued?.length ?? 0) >= QUEUE_MAX) return
    const item: QueuedMessage = { id: newId(), text: content, at: Date.now(), ...(now ? { now: true } : {}) }
    // 「いま伝える」は先頭に（ほかの「終わったら送る」より先に送る）
    updateConv(convId, (c) => ({ ...c, queued: now ? [item, ...(c.queued ?? [])] : [...(c.queued ?? []), item] }))
    if (!isBusy(find(convId)!) && !openRun(find(convId)!)) void flushQueue(convId)
  }

  function queueRemove(convId: string, id: unknown): void {
    if (!find(convId)?.queued) return
    updateConv(convId, (c) => {
      const queued = (c.queued ?? []).filter((q) => q.id !== id)
      const { queued: _q, ...rest } = c
      return queued.length > 0 ? { ...rest, queued } : rest
    })
  }

  /** あとで送る依頼を、前から1つ送る（送れないときは、そのまま残す。次に実行が終わったときに、また試す） */
  async function flushQueue(convId: string): Promise<void> {
    const conv = find(convId)
    if (!conv || !queueReady(conv) || controllers.has(convId) || preparing.has(convId) || sendBlocker(conv, state.keys, state.models)) return
    const [first] = conv.queued!
    queueRemove(convId, first.id)
    // 0.6.65：「いま伝える」で前の返事を止めて送るときは、前の依頼の残りも続けるよう頼む
    await send(convId, first.text, undefined, undefined, actor, undefined, undefined, undefined, first.now === true)
  }

  /**
   * 「いま伝える」。マネージャー型の実行なら、マネージャーに渡す（マネージャーが、作業者に伝えるか、まだ始まっていない作業を直すか、答えるだけかを決める）。
   * ふつうの会話なら、いまの返事を止めて、止まったらすぐ、この文を会話の続きとして送る。どちらもできないときは「終わったら送る」に入れる
   */
  async function steer(convId: string, text: unknown): Promise<void> {
    const conv = find(convId)
    if (!conv) return
    const way = steerWay(conv)
    if (way === 'manager') return talkToManager(convId, text)
    if (way === 'restart') {
      queueAdd(convId, text, true)
      stop(convId)
      return
    }
    queueAdd(convId, text)
  }

  /**
   * 0.6.0（A）：全体のタブから、実行の途中で、マネージャーに話しかける。マネージャーは、
   * 作業者に伝える（tell）・まだ始まっていない作業を書き直す（plan。人の承認が要る）・決めたことをノートに書く（note）・答えるだけ（reply）、のどれかを選ぶ
   */
  async function talkToManager(convId: string, text: unknown): Promise<void> {
    const content = typeof text === 'string' ? text.trim().slice(0, 4000) : ''
    const conv = find(convId)
    if (!conv || !content) return
    // 0.6.65：マネージャーが別の話を考えているあいだに届いたものは、捨てずに待たせて、順に渡す
    if (talks.has(convId)) {
      talkWaiting.set(convId, [...(talkWaiting.get(convId) ?? []), content].slice(-QUEUE_MAX))
      return
    }
    const manager = conv.seats.find((s) => s.id === conv.mode.managerSeatId)
    const run = conv.runs.find((r) => (r.status === 'running' || r.status === 'awaiting_decision') && r.plan && r.board && !r.direct)
    // 0.6.65：渡せる実行が、もう終わっていたら、捨てずに「終わったら送る」に入れる（新しい依頼として送る）
    if (!manager || !run?.plan || !run.board) {
      queueAdd(convId, content)
      return
    }
    talkRecord(convId, run.id, content, { talk: true })
    const ac = new AbortController()
    talks.set(convId, ac)
    try {
      const fresh = find(convId)!
      const ctx = new RunContext(contextOptions(fresh, run.id, ac.signal))
      const request = fresh.entries.find((e) => e.runId === run.id && e.seatId === null)?.content ?? ''
      const messages = talkMessages({ manager, request, plan: run.plan, board: run.board, seats: fresh.seats, decisions: fresh.note?.decisions ?? '', text: content })
      const entry = await ctx.call({ id: `talk-${newId()}`, seatIds: [manager.id], order: 'sequential', context: { type: 'brief', messages }, jsonSchema: TALK_SCHEMA, kind: 'message' }, manager, messages)
      if (!entry) return
      if (entry.status !== 'done') {
        updateConv(convId, (c) => ({ ...c, entries: c.entries.map((e) => (e.id === entry.id ? { ...e, talk: true } : e)) }))
        return
      }
      const now = find(convId)?.runs.find((r) => r.id === run.id)
      const decision = parseTalk(entry.content, now?.plan ?? run.plan, now?.board ?? run.board)
      // 答えは、JSON のままではなく、人への返事として見せる
      updateConv(convId, (c) => ({ ...c, entries: c.entries.map((e) => (e.id === entry.id ? { ...e, content: decision.reply, talk: true } : e)) }))
      if (decision.action === 'tell') await messageSeat(convId, decision.seatId, decision.text, false, undefined, { seatId: manager.id, name: manager.name })
      else if (decision.action === 'add') {
        // 0.6.65：新しい作業を、いまの作業を止めずに、計画の後ろに足す。実行が、もう動いていなければ、あとで新しい依頼として送る
        const live = find(convId)?.runs.find((r) => r.id === run.id)
        if (live?.status === 'running' && inboxes.has(run.id)) pushDecision(run.id, { taskId: '', action: 'add', tasks: decision.tasks, text: content })
        else queueAdd(convId, content)
      } else if (decision.action === 'plan') {
        updateRun(convId, run.id, (r) => ({ ...r, amendAsk: { id: newId(), tasks: decision.tasks } }))
        // 人が答えるまで、その作業を始めない（動いている実行だけ）
        pushDecision(run.id, { taskId: decision.tasks[0]?.id ?? '', action: 'amend_hold', ids: decision.tasks.map((t) => t.id), on: true })
      }
      else if (decision.action === 'note')
        updateConv(convId, (c) => {
          const note = c.note ?? emptyNote()
          return { ...c, note: humanEdit(note, 'decisions', `${note.decisions.trim()}\n- ${decision.decision}`.trim().slice(0, NOTE_LIMIT * 2)) }
        })
    } finally {
      if (talks.get(convId) === ac) talks.delete(convId)
      // 0.6.65：待たせていた話しかけを、次に渡す
      const [next, ...rest] = talkWaiting.get(convId) ?? []
      if (rest.length > 0) talkWaiting.set(convId, rest)
      else talkWaiting.delete(convId)
      if (next) void talkToManager(convId, next)
    }
  }

  /** 動いている実行に、判断を渡す（受け口が無ければ、何もしない） */
  function pushDecision(runId: string, decision: CheckpointDecision): void {
    const box = inboxes.get(runId)
    if (!box) return
    box.queue.push(decision)
    for (const wake of box.wake.splice(0)) wake()
  }

  /** 0.6.0（A）：マネージャーが出した、まだ始まっていない作業の書き直しを、承認する・やめる（新しい権限は、足さない） */
  function decideAmend(convId: string, runId: string, approve: boolean): void {
    const run = find(convId)?.runs.find((r) => r.id === runId)
    const ask = run?.amendAsk
    if (!run || !ask) return
    updateRun(convId, runId, (r) => ({ ...r, amendAsk: undefined }))
    if (!approve || !run.plan || !run.board || ask.tasks.length === 0) {
      // やめた：待たせていた作業を、そのまま始める
      if (run.status === 'running' && ask.tasks.length > 0) pushDecision(runId, { taskId: ask.tasks[0].id, action: 'amend_hold', ids: ask.tasks.map((t) => t.id), on: false })
      return
    }
    const decision: CheckpointDecision = { taskId: ask.tasks[0].id, action: 'amend', tasks: ask.tasks }
    if (run.status === 'running') {
      pushDecision(runId, decision)
      return
    }
    if (run.status !== 'awaiting_decision') return
    const applied = applyCheckpoint(run.plan, run.board, decision)
    if (applied.plan !== run.plan) updateRun(convId, runId, (r) => ({ ...r, plan: applied.plan, planRev: (r.planRev ?? 0) + 1 }))
  }

  /** エージェントの作業の、差分の全体か、全部の出力を読んで、頼んだ画面に送る（状態には入れない） */
  async function viewAgent(convId: string, runId: string, taskId: string, what: 'diff' | 'log'): Promise<void> {
    const key = find(convId)
      ?.runs.find((r) => r.id === runId)
      ?.board?.find((s) => s.taskId === taskId)?.agent?.key
    if (!key || !platform.agents || (what !== 'diff' && what !== 'log')) return
    let text = ''
    try {
      text = await platform.agents.view(runId, key, what)
    } catch {
      text = ''
    }
    publish({ type: 'agent_view', convId, runId, taskId, what, text })
  }

  // ---- コマンドの受け口 ----

  function handle(command: CoreCommand, from?: Actor): void {
    // どの画面からのコマンドかを、その場の処理のあいだだけ、覚えておく（待ちの入る処理の続きには、付かない）
    origin = typeof command.origin === 'string' ? command.origin.slice(0, 64) : undefined
    // だれからのコマンドかは、チームで動かすエンジンでだけ入る（権限は Rust 側が確かめてから渡す。ここでは、予算の計算と、だれの発言かに使う）
    actor = from && typeof from.id === 'string' && typeof from.name === 'string' ? { id: from.id.slice(0, 64), name: from.name.slice(0, 60) } : undefined
    try {
      route(command)
    } finally {
      origin = undefined
      actor = undefined
    }
  }

  function route(command: CoreCommand): void {
    switch (command.type) {
      case 'hello':
        return publishSnapshot()
      case 'conversation_new':
        return newConversation(command.id)
      case 'conversation_shelf':
        return shelve(command.id, command.shelf === 'later' || command.shelf === 'done' ? command.shelf : null)
      case 'conversation_rename': {
        const title = command.title.trim()
        if (title) updateConv(command.id, (c) => ({ ...c, title }))
        return
      }
      case 'conversation_remove':
        return removeConversation(command.id)
      case 'seat_add':
        if (!editable(command.convId)) return
        return updateConv(command.convId, (c) => {
          const seat = nextSeat(c.seats)
          // 0.6.48：役割を選んで足す。知らない役割は、ふつうの席として足す（スマホなど、外から来たコマンドでも、変な値は入れない）
          // いまの進め方で選べない役割（話し合いのときの「指揮」など）も、ふつうの席にする
          const part = command.part && addParts(c.mode, c.seats.length).includes(command.part) ? command.part : undefined
          const mode: typeof c.mode =
            part === 'manager'
              ? { ...c.mode, managerSeatId: seat.id }
              : part === 'reviewer'
                ? { ...c.mode, reviewerSeatId: seat.id }
                : part === 'summarizer'
                  ? { ...c.mode, summarizerSeatId: seat.id }
                  : c.mode
          return { ...c, seats: [...c.seats, seat], mode }
        })
      case 'seat_update':
        if (!editable(command.convId)) return
        return updateSeat(command.convId, command.seatId, command.patch)
      case 'seat_move':
        if (!editable(command.convId)) return
        return updateConv(command.convId, (c) => {
          const from = c.seats.findIndex((s) => s.id === command.seatId)
          const to = from + command.delta
          if (from < 0 || to < 0 || to >= c.seats.length) return c
          const seats = [...c.seats]
          ;[seats[from], seats[to]] = [seats[to], seats[from]]
          return { ...c, seats }
        })
      case 'seat_remove':
        if (!editable(command.convId)) return
        return updateConv(command.convId, (c) => {
          // いまの進め方に要る数より、少なくはしない（1対1は1つ、ほかは2つ）。減らすときは、進め方を選び直す
          if (!canRemoveSeat(c.mode, c.seats.length)) return c
          return {
            ...c,
            seats: c.seats.filter((s) => s.id !== command.seatId),
            mode: {
              ...c.mode,
              summarizerSeatId: c.mode.summarizerSeatId === command.seatId ? null : c.mode.summarizerSeatId,
              managerSeatId: c.mode.managerSeatId === command.seatId ? null : c.mode.managerSeatId,
              ...(c.mode.reviewerSeatId === command.seatId ? { reviewerSeatId: null } : {}),
            },
          }
        })
      case 'mode_choose':
        return chooseMode(command.convId, command.choice)
      case 'tool_decide':
        return decideTool(command.convId, command.approvalId, command.allow === true, command.always === true)
      case 'image_view':
        return void viewImage(command.convId, String(command.imageId))
      case 'doc_new':
        return newDoc(command.convId, command.kind === 'sheet' ? 'sheet' : 'doc')
      case 'doc_save':
        return saveDoc(command.convId, String(command.docId), typeof command.content === 'string' ? command.content : undefined, typeof command.title === 'string' ? command.title : undefined)
      case 'doc_restore':
        return restoreDocTo(command.convId, String(command.docId), Number(command.rev))
      case 'doc_remove':
        return removeDoc(command.convId, String(command.docId))
      case 'memory_add':
        return void addToMemory(String(command.scope), String(command.text ?? ''), command.convId)
      case 'memory_edit':
        return editMemory(String(command.scope), String(command.id), String(command.text ?? ''))
      case 'memory_remove':
        return removeMemory(String(command.scope), String(command.id))
      case 'memory_clear':
        return clearMemory(typeof command.scope === 'string' ? command.scope : undefined)
      case 'memory_reload':
        return void loadMemory()
      case 'memory_use':
        return useMemory(command.convId, command.on === true)
      case 'memory_drop':
        return dropMemory(command.convId, String(command.id))
      case 'play_check_use':
        return usePlayCheck(command.convId, command.on === true)
      case 'limits_set':
        return setConvLimits(command.convId, command.patch)
      case 'watch_close':
        return closeWatch(command.convId, command.runId)
      case 'auto_integrate_use':
        return useAutoIntegrate(command.convId, command.on === true)
      case 'mode_set':
        if (!editable(command.convId)) return
        return updateConv(command.convId, (c) => ({ ...c, mode: applyModeChange(c.mode, command.change) }))
      case 'budget_set':
        // 0.6.14：-1 は無制限
        if (!editable(command.convId) || !Number.isFinite(command.budgetUsd) || (command.budgetUsd < 0 && command.budgetUsd !== UNLIMITED)) return
        return updateConv(command.convId, (c) => ({ ...c, budgetUsd: command.budgetUsd }))
      case 'send':
        return void send(command.convId, command.text, command.attachments)
      case 'send_choice':
        if (!['integrate', 'continue', 'cancel'].includes(command.choice)) return
        return void chooseIntegrate(command.convId, command.choice)
      case 'workspace_sync':
        return void syncWorkspace(command.convId)
      case 'stop':
        return stop(command.convId)
      case 'plan_edit':
        return editPlan(command.convId, command.plan, typeof command.base === 'number' ? command.base : undefined)
      case 'plan_approve':
        return void approvePlan(command.convId)
      case 'plan_regenerate':
        return void regeneratePlan(command.convId)
      case 'run_cancel':
        return cancelRun(command.convId)
      case 'task_decide':
        return void decideTask(command.convId, command.taskId, command.decision)
      case 'task_recover':
        return void recoverInterrupted(command.convId, command.taskId, command.choice)
      case 'checkpoint_decide':
        return void decideCheckpoint(command.convId, command)
      case 'task_later':
        return void reviewLater(command.convId, String(command.runId), String(command.taskId), command.kind)
      case 'play_stop':
        return void stopPlay(command.convId, String(command.runId), String(command.key))
      case 'play_secrets_ok':
        return void playWithSecrets(command.convId, String(command.runId), String(command.key))
      case 'ws_play':
        // 0.6.16：画面から頼めるのは、止めるだけ（開くのは、チャットで頼んだときだけ）
        return void (command.action === 'stop' ? stopWorkspacePlay(command.convId) : undefined)
      case 'ws_play_secrets_ok':
        return void workspacePlayWithSecrets(command.convId)
      case 'open_tool':
        return void answerOpenTool(command.reqId, command.convId, command.action, command.target, command.file)
      case 'control_tool':
        return void answerControl(command.reqId, command.tool, command.args)
      case 'play_send_back':
        return void sendBack(command.convId, String(command.runId), String(command.taskId), typeof command.notes === 'string' ? command.notes : '')
      case 'diff_comment':
        return commentDiff(command.convId, String(command.runId), String(command.taskId), command.add, command.remove)
      case 'diff_send_back':
        return void sendBackComments(command.convId, String(command.runId), String(command.taskId))
      case 'task_reread':
        return void rereadTask(command.convId, String(command.runId), String(command.taskId))
      case 'seat_message':
        return void messageSeat(command.convId, String(command.seatId), command.text, command.now === true)
      case 'seat_handover':
        return void handoverSeat(command.convId, String(command.seatId))
      case 'seat_handback':
        return handbackSeat(command.convId, String(command.seatId), command.text)
      case 'seat_handover_reopen':
        return void reopenHandover(command.convId, String(command.seatId))
      case 'manager_message':
        return void talkToManager(command.convId, command.text)
      case 'queue_add':
        return queueAdd(command.convId, command.text)
      case 'queue_remove':
        return queueRemove(command.convId, command.id)
      case 'steer':
        return void steer(command.convId, command.text)
      case 'amend_decide':
        return decideAmend(command.convId, String(command.runId), command.approve === true)
      case 'note_edit':
        return editNote(command.convId, command.section, command.text)
      case 'note_repo':
        return updateConv(command.convId, (c) => ({ ...c, note: { ...(c.note ?? emptyNote()), inRepo: command.inRepo === true } }))
      case 'run_resume':
        return void resumeRun(command.convId)
      case 'settings_update':
        return updateSettings(command.patch)
      case 'team_sync': {
        // 送ってくるのは、エンジンを動かしているサーバーだけ（画面からのものは、Rust 側が通さない）
        const team = normalizeTeam(command.team)
        state = { ...state, team }
        return publish({ type: 'team', team })
      }
      case 'models_reload':
        // 0.6.52：人が「読み直す」を押したときは、覚えておいた CLI のログインの様子も捨てる（ログインし直した直後に、古い様子を使わない）
        if (command.providerId === CLI_PROVIDER_ID || command.providerId === AGENT_PROVIDER_ID) statusCache = undefined
        return void loadModels(command.providerId)
      case 'template_apply':
        return applyTemplate(command.convId, command.templateId)
      case 'subscription_start':
        return startWithSubscription(command.convId, command.template)
      case 'seat_switch':
        return switchSeat(command.convId, command.seatId)
      case 'seat_switch_undo':
        return undoSwitch(command.convId, command.seatId)
      case 'summarize':
        return void summarize(command.convId)
      case 'entry_redo':
        return void redoEntry(command.convId, command.entryId)
      case 'rewind':
        return void rewindTo(command.convId, command.entryId).then((out) => {
          updateConv(command.convId, (c) => ({ ...c, rewindError: out.ok ? undefined : { reason: out.reason, at: Date.now() } }))
        })
      case 'rewind_undo':
        return void undoRewind(command.convId, command.rewindId).then((out) => {
          updateConv(command.convId, (c) => ({ ...c, rewindError: out.ok ? undefined : { reason: out.reason, at: Date.now() } }))
        })
      case 'task_rewind':
        return void rewindTask(command.convId, command.runId, command.taskId, command.seq)
      case 'task_rewind_undo':
        return void rewindTaskUndo(command.convId, command.runId, command.taskId)
      case 'retry_via_openrouter':
        return retryViaOpenRouter(command.convId, command.entryId)
      case 'agent_integrate':
        return void integrateRun(command.convId, command.runId)
      case 'agent_undo_integrate':
        return void undoAutoIntegration(command.convId, command.runId)
      case 'auto_notice_close':
        return closeAutoNotice(command.convId, command.runId)
      case 'away_seen':
        return markAwaySeen(command.runs)
      case 'pr_push':
        return void pushPr(command.convId, command.runId)
      case 'pr_refresh':
        return void refreshPr(command.convId, command.runId)
      case 'pr_fix':
        return void fixPr(command.convId, command.runId, command.seatId)
      case 'pr_autofix':
        return setPrAutoFix(command.convId, command.runId, command.seatId, command.max)
      case 'agent_keep':
        return void settleRun(command.convId, command.runId, false)
      case 'agent_discard':
        return void settleRun(command.convId, command.runId, true)
      case 'agent_view':
        return void viewAgent(command.convId, command.runId, command.taskId, command.what)
      case 'issue_list':
        return void listIssues(command.convId, origin)
      case 'schedule_set':
        return setSchedule(command.convId, command.schedule, command.scheduleId, command.add)
      case 'schedule_run':
        return void fireSchedule(command.convId, command.scheduleId, Date.now())
      case 'watch_set':
        return setWatch(command.convId, command.watch)
      case 'watch_check':
        return void checkWatch(command.convId)
      case 'issue_read':
        return void readIssue(command.convId, command.number, origin)
      case 'compare_start':
        return void startCompare(command.convId, command.text)
      case 'bench_start':
        return void startBench(command.convId, command.text, command.plan, command.solo)
      case 'refresh':
        return void refreshAll()
      case 'news_dismiss':
        return dismissNews()
      case 'favorite_toggle':
        return toggleFavorite(command.providerId, command.modelId)
    }
  }

  async function init(): Promise<void> {
    let conversations: Conversation[] = []
    const regrounded: string[] = []
    let settings = DEFAULT_SETTINGS
    try {
      const loaded = await platform.storage.load()
      settings = normalizeSettings(loaded.settings)
      // 0.6.8（ISSUES 297）：形が壊れた会話も、読めるところだけ使う（足りない数は 0 など）。ファイルは書き換えない。
      // 1つの会話の読み込みに失敗しても、ほかの会話は読む
      for (const raw of Array.isArray(loaded.conversations) ? (loaded.conversations as unknown[]) : []) {
        const repaired = repairConversation(raw, settings.defaultBudgetUsd)
        if (!repaired) continue
        let c = repaired
        try {
          // 前の版で保存した、Google の検索の候補と出典は、ここで外す（あとで、書き直す）
          const kept = forStorage(c)
          if (kept !== c) regrounded.push(c.id)
          c = closeInterrupted(kept)
          // 前回動いていたもの（開いたもの）は、アプリを終えたときに止まっている
          if (c.runs.some((r) => r.play)) c = { ...c, runs: c.runs.map(settlePlays) }
          if (playActive(c.wsPlay)) c = { ...c, wsPlay: { ...c.wsPlay!, status: 'stopped' } }
          // 0.6.16：前回の同意の待ちは、捨てる（開くのは、また頼んだとき）
          if (c.wsPlay?.status === 'consent') c = { ...c, wsPlay: undefined }
          // 作業ノートは、知らない形を捨ててから使う
          if (c.note !== undefined) c = { ...c, note: normalizeNote(c.note) }
        } catch {
          // 整えるのに失敗した会話は、整えたところまでで出す（保存はしない）
        }
        conversations.push(c)
      }
      conversations.sort((a, b) => b.updatedAt - a.updatedAt)
    } catch {
      // 保存先が読めなくても、空の状態で動かす
    }
    let keys = NO_KEYS
    try {
      keys = await platform.keyReadiness()
    } catch {
      // キーの状態が分からなければ、未登録として扱う
    }
    applyCustomProviders(keys)
    let dismissedAt = 0
    try {
      const blob = (await platform.storage.loadBlob(SEEN_BLOB)) as { firstSeen?: unknown; dismissedAt?: unknown } | null
      if (blob?.firstSeen && typeof blob.firstSeen === 'object') firstSeen = blob.firstSeen as typeof firstSeen
      if (typeof blob?.dismissedAt === 'number') dismissedAt = blob.dismissedAt
    } catch {
      // 記録が読めなければ、いまの一覧を「前からあったもの」として覚え直す
    }
    state = { ...state, conversations, settings, keys, news: { items: [], dismissedAt } }
    // 中断した実行に、残ったエージェントのプロセスがあれば、止める（起動のときに Rust 側でも止めている。念のため）
    for (const conv of conversations) {
      for (const run of conv.runs) if (run.status === 'interrupted') platform.agents?.stop(run.id)
    }
    if (state.conversations.length === 0) newConversation(newId())
    // 外したものを、PC の履歴からも消す（更新の時刻は変えない）
    for (const id of regrounded) queueSave(id)
    publishSnapshot()
    // 0.6.24：決まった時間に動かす予定があれば、時刻を見始める
    armSchedules()
    // 0.6.65：出来事で動かすものがあれば、確かめ始める（最初は、少し待ってから）
    armWatches()
    platform.onKeysChanged(() => void refreshKeys())
    // エージェントの登録が変わったら、エージェントの席の「モデル一覧」を取り直す
    platform.agents?.onChanged(() => {
      // 0.6.52：登録が変わったら、覚えておいた CLI のログインの様子を捨てる（続けて登録したとき、古い様子で一覧を作らないように）
      statusCache = undefined
      void loadModels(AGENT_PROVIDER_ID)
      void loadModels(CLI_PROVIDER_ID)
    })
    // 外のサービス（MCP）：サーバーの様子を読み、変わるたびに、読み直す
    platform.mcp?.onChanged(() => void loadMcp())
    void loadMcp()
    void loadMemory()
    // 起動時に1回取り直し、そのあとは設定した間隔で取り直す
    void refreshAll()
    scheduleRefresh()
  }

  return { init, handle, getState: () => state }
}
