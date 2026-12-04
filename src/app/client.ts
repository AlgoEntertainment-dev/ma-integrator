import { setCustomProviders } from '../providers'
import { create } from 'zustand'

/** 0.6.31：設定の画面の項目（左の一覧） */
export type SettingsPage = 'general' | 'plan' | 'keys' | 'agents' | 'tools' | 'mcp' | 'media' | 'limits' | 'data' | 'about'
import type { AgentKind, CliStatus, CliTry, ModeConfig, NoteSection, Plan, RecoveryChoice, Seat, UnverifiedDecision } from '../engine'
import type { AttachmentRef } from '../engine'
import { AGENT_VIEWS, IMAGE_VIEWS, keepRecent } from './viewCache'
import type { AgentAdminApi, AgentInfo, BrowserView, ControlAdminApi, DataAdminApi, PreviousDataApi, EnvView, FilesApi, KeyApi, KeyStatus, PickResult, PickView, SharedConfig, SharedView, TerminalApi, ToolsView, Transport, WorkspaceCommands, WorkspaceInfo, WslStatus } from './platform'
import { applyEvent, receptionOf, PROTOCOL_VERSION, type CoreCommand, type CoreEvent, type CoreState } from './protocol'
import { BUNDLED_CATALOG } from '../catalog'
import { t } from '../i18n'
import type { McpAdminApi, McpServerView, NewMcpServer } from './mcp'
import type { ModeChoice, SeatPart } from './modeChoice'
import type { LimitKey } from './limits'
import type { ScheduleInput } from './schedule'
import type { WatchInput } from './watch'
import { DEFAULT_SETTINGS, NO_KEYS, NO_NEWS, type Settings } from './types'
import { createUpdateWatcher, type UpdateState, type UpdateWatcher, type UpdaterApi } from './updater'
import { CLI_PROVIDER_ID, CLI_SEAT_KINDS } from '../engine/cliSeat'
import { firstCliSeat, pristineFirstConversation } from './firstSeat'
import { firstOpenable } from './crashes'
import { openTerminalPanel } from './terminalPanel'
import { appendIssue, type IssueItem } from './issues'
import { composerText, setComposerText } from './composerText'

// 画面側。コアの状態の「写し」を持ち、操作はコマンドとして送るだけ。
// PC の画面でも、将来のスマホの画面でも、ここから先は同じ（つなぐ経路だけが違う）。

export interface AppState extends CoreState {
  /** コアから状態の全体を受け取ったか */
  loaded: boolean
  // ---- ここから下は、この画面だけの状態（ほかの画面とは共有しない） ----
  currentId: string | null
  settingsOpen: boolean
  /** 0.6.31：設定の画面で、開いている項目 */
  settingsPage: SettingsPage
  /** 0.6.59：API キーのページで、出して見せる会社（キーを登録していない会社は、ふだん出さない） */
  keyReveal: string
  /** 記憶の一覧の画面を、開いているか */
  memoryOpen: boolean
  /** 会話の横に開いている、文書・表（会話の ID → 文書の番号。list は、一覧）。この画面だけが持つ */
  docView: Record<string, string>
  /** 大きく開いている画像（この画面だけ） */
  imageOpen: { convId: string; imageId: string } | null
  /** コアに頼んで届いた、画像の元の大きさのもの（「会話ID/画像の番号」→ data URL）。この画面だけが持つ */
  imageViews: Record<string, string>
  /** 設定画面に出すキーの状態（末尾4文字つき）。この PC の画面だけが持つ */
  keyStatus: KeyStatus | null
  /** アプリ本体の更新の状態。更新の仕組みが無い環境（ブラウザでの開発）では idle のまま */
  update: UpdateState
  /** いま動いているアプリの版。分からなければ null */
  appVersion: string | null
  /** 同じ会話を、ほかの画面と同時に編集したことの知らせ。plan＝自分の計画の編集が、受け付けられなかった／other＝入力中に、ほかの画面が変えた */
  editNotice: { convId: string; kind: 'plan' | 'other' } | null
  /** コアに頼んで届いた、エージェントの作業の差分・ログ（「実行ID/タスクID/種類」→ 中身）。この画面だけが持つ */
  agentViews: Record<string, string>
  /** 0.6.24：頼んだ Issue の一覧（この画面だけ）。loading は、頼んで待っているあいだ */
  issueView: { convId: string; loading: boolean; items?: IssueItem[]; error?: string; note?: string } | null
}

/** 差分・ログの置き場所の名前 */
export const agentViewKey = (runId: string, taskId: string, what: 'diff' | 'log'): string => `${runId}/${taskId}/${what}`

const LOCAL_INITIAL = {
  loaded: false,
  currentId: null,
  settingsOpen: false,
  settingsPage: 'general' as SettingsPage,
  keyReveal: '',
  memoryOpen: false,
  docView: {} as Record<string, string>,
  imageOpen: null as { convId: string; imageId: string } | null,
  imageViews: {} as Record<string, string>,
  keyStatus: null,
  update: { status: 'idle' } as UpdateState,
  appVersion: null,
  agentViews: {} as Record<string, string>,
  issueView: null as AppState['issueView'],
  editNotice: null as { convId: string; kind: 'plan' | 'other' } | null,
}

const EMPTY_CORE: CoreState = {
  protocol: PROTOCOL_VERSION,
  seq: 0,
  conversations: [],
  settings: DEFAULT_SETTINGS,
  models: {},
  keys: NO_KEYS,
  catalog: BUNDLED_CATALOG,
  news: NO_NEWS,
  team: null,
  mcp: [],
}

export const useApp = create<AppState>()(() => ({
  ...EMPTY_CORE,
  ...LOCAL_INITIAL,
}))

const get = useApp.getState
const set = useApp.setState

let transport: Transport | null = null
let keyApi: KeyApi | null = null
let updates: UpdateWatcher | null = null
let lastSeq: number | null = null

// ---- イベントの受け取り ----

/** 断片は少しためてから反映する（1文字ごとに描き直さないため）。画面側だけの工夫 */
const DELTA_FLUSH_MS = 50
let pendingDeltas: CoreEvent[] = []
let flushTimer: ReturnType<typeof setTimeout> | undefined

function applyAll(events: CoreEvent[]): void {
  if (events.length === 0) return
  set((s) => {
    let core: CoreState = s
    for (const e of events) core = applyEvent(core, e)
    // いま見ている会話が無くなっていたら、先頭の会話に移る。
    // 0.6.8（A3）：表示に失敗した会話は、自動では開かない（起動のときも。人が選べば開く）
    const currentId = core.conversations.some((c) => c.id === s.currentId) ? s.currentId : firstOpenable(core.conversations.map((c) => c.id))
    // チームの情報は、無いつなぎ先では「無い」にする（前のつなぎ先のものを、残さない）
    return { ...core, team: core.team ?? null, mcp: core.mcp ?? [], currentId, loaded: true }
  })
  // 0.6.45：自分で足した接続先（キーの状態と一緒に届く）を、画面の側の接続先の一覧にも入れる
  setCustomProviders(get().keys.custom ?? [])
}

function flushDeltas(): void {
  clearTimeout(flushTimer)
  flushTimer = undefined
  const events = pendingDeltas
  pendingDeltas = []
  applyAll(events)
}

export function receive(event: CoreEvent): void {
  const reception = receptionOf(lastSeq, event)
  if (reception === 'ignore') return
  if (reception === 'resync') {
    // イベントを取りこぼした。たまっている断片は捨てて、全体を取り直す
    pendingDeltas = []
    lastSeq = null
    transport?.send({ type: 'hello' })
    return
  }
  lastSeq = event.seq
  if (event.type === 'entry_delta') {
    pendingDeltas.push(event)
    flushTimer ??= setTimeout(flushDeltas, DELTA_FLUSH_MS)
    return
  }
  // 順番を保つため、たまっている断片を先に反映する
  flushDeltas()
  applyAll([event])
  // 同時に編集したときの知らせ：
  // - 自分の計画の編集が、受け付けられなかった（ほかの画面が、先に変えていた）
  // - 入力している途中に、ほかの画面が、同じ会話を変えた（入力欄は、最新の内容に変わる）
  if (event.type === 'conflict' && event.by === clientId) set({ editNotice: { convId: event.convId, kind: 'plan' } })
  if (event.type === 'conversation' && event.by && event.by !== clientId && event.conversation.id === get().currentId && isEditing()) {
    set({ editNotice: { convId: event.conversation.id, kind: 'other' } })
  }
  // 頼んでおいた画像が届いた（0.6.7：新しいほうから4枚、合わせて約 48MB までだけ持つ）
  if (event.type === 'image_view') {
    set((s) => ({ imageViews: keepRecent(s.imageViews, imageViewKey(event.convId, event.imageId), `data:${event.mime};base64,${event.data}`, IMAGE_VIEWS.entries, IMAGE_VIEWS.chars) }))
  }
  // 頼んでおいた差分・ログが届いた（状態には入らないので、この画面で持つ。0.6.7：新しいほうから6つまで。それまでは、開いたぶんだけたまっていた）
  // 0.6.24：この画面が頼んだ Issue の一覧と、選んだ Issue（選んだものは、入力欄に足す）
  if (event.type === 'issue_list' && event.by === clientId) {
    set({ issueView: { convId: event.convId, loading: false, ...(event.items ? { items: event.items } : {}), ...(event.error ? { error: event.error } : {}) } })
  }
  if (event.type === 'issue_text' && event.by === clientId) {
    if (event.issue) {
      setComposerText(event.convId, appendIssue(composerText(event.convId), event.issue))
      set({ issueView: { convId: event.convId, loading: false, note: t.issues.added(event.issue.number) } })
    } else set((s) => ({ issueView: { convId: event.convId, loading: false, items: s.issueView?.items, error: event.error } }))
  }
  if (event.type === 'agent_view') {
    set((s) => ({ agentViews: keepRecent(s.agentViews, agentViewKey(event.runId, event.taskId, event.what), event.text, AGENT_VIEWS.entries, AGENT_VIEWS.chars) }))
  }
}

export interface ConnectOptions {
  transport: Transport
  keyApi: KeyApi
  updater?: UpdaterApi
  files?: FilesApi
  agents?: AgentAdminApi
  /** 外のサービス（MCP）のサーバーを足す・外す窓口（PC の画面だけ） */
  mcp?: McpAdminApi
  /** 書き出し：保存先を選ぶ画面を出して、保存する（PC の画面だけ。無ければ、ブラウザの「ダウンロード」を使う） */
  saveFile?: (name: string, data: Uint8Array) => Promise<string | null>
  /** 記憶のメモのフォルダを、OS のファイルの画面で開く（PC の画面だけ） */
  openMemoryFolder?: () => void
  /** 通り道がつながってから、状態の全体を取りに行く（別の場所のエンジンにつなぐとき。つながったら、橋渡しの側が頼む） */
  waitForLink?: boolean
  /** 0.6.1（D）：画面が使えるようになったことを、PC 版の Rust に知らせる（起動の速さを、この PC に控える） */
  startupReady?: () => void
}

/** つなぎ直すたびに増える番号。前のつなぎ先から遅れて届いたイベントを、捨てるのに使う */
let connection = 0

/**
 * コアにつなぐ。つないだら、状態の全体を送ってもらう。
 * もう一度呼ぶと、つなぎ先を替える（画面の状態は、新しいつなぎ先のものに入れ替わる）
 */
let startupReady: (() => void) | undefined
/** 画面が使えるようになった（起動のときに1回） */
export const reportReady = (): void => {
  startupReady?.()
  startupReady = undefined
}

export function connect(options: ConnectOptions): void {
  if (options.startupReady) startupReady = options.startupReady
  const mine = ++connection
  const switching = transport !== null
  transport = options.transport
  keyApi = options.keyApi
  filesApi = options.files
  agentAdmin = options.agents
  mcpAdmin = options.mcp
  memoryFolder = options.openMemoryFolder
  fileSaver = options.saveFile
  lastSeq = null
  pendingDeltas = []
  clearTimeout(flushTimer)
  flushTimer = undefined
  // つなぎ先を替えたときは、前のつなぎ先の会話や設定を、画面に残さない
  if (switching) set({ ...EMPTY_CORE, ...LOCAL_INITIAL, update: get().update, appVersion: get().appVersion })
  transport.onEvent((event) => {
    if (mine === connection) receive(event)
  })
  if (!options.waitForLink) transport.send({ type: 'hello' })
  keyApi.onChanged(() => {
    if (mine === connection) void refreshKeyStatus()
  })
  void refreshKeyStatus()
  if (options.updater) watchUpdates(options.updater)
  // 0.6.17：ターミナルを開いた（チャットの「ターミナル開いて」でも）：その会話のターミナルの欄を出す
  options.agents?.terminal?.onChanged((e) => {
    if (mine === connection && e.convId && e.focus) openTerminalPanel(e.convId, e.focus)
  })
}

/** アプリ本体の更新を、起動時と、起動中も定期的に確認する */
function watchUpdates(api: UpdaterApi): void {
  updates?.stop()
  updates = createUpdateWatcher(api, (update) => set({ update }))
  updates.start()
  api.currentVersion().then(
    (appVersion) => set({ appVersion }),
    () => undefined,
  )
}

/** この画面の名前（起動のたびに作る）。コマンドに付けて、同時に編集したときに「ほかの画面の変更か」を見分ける */
const clientId: string = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `c${Date.now()}`

const dispatch = (command: CoreCommand): void => transport?.send({ ...command, origin: clientId })

// ---- 操作（コマンドを送る） ----

export const newId = (): string => crypto.randomUUID()

export function newConversation(): void {
  const id = newId()
  dispatch({ type: 'conversation_new', id })
  // 作った会話を、この画面で開く（届く前でも、届いた時点で選ばれる）
  set({ currentId: id })
}

export const selectConversation = (id: string): void => set({ currentId: id })
/** 0.6.8（A2）：表示に失敗した会話を閉じて、ほかの会話（表示に失敗していないもの）に移る */
export const closeConversationView = (id: string): void =>
  set((s) => ({ currentId: firstOpenable(s.conversations.map((c) => c.id), id) }))
export const renameConversation = (id: string, title: string): void => dispatch({ type: 'conversation_rename', id, title })
export const shelveConversation = (id: string, shelf: 'later' | 'done' | null): void => dispatch({ type: 'conversation_shelf', id, shelf })
export const removeConversation = (id: string): void => dispatch({ type: 'conversation_remove', id })

export const addSeat = (convId: string, part?: SeatPart): void => dispatch({ type: 'seat_add', convId, ...(part ? { part } : {}) })
export const updateSeat = (convId: string, seatId: string, patch: Partial<Omit<Seat, 'id'>>): void =>
  dispatch({ type: 'seat_update', convId, seatId, patch })
export const moveSeat = (convId: string, seatId: string, delta: -1 | 1): void =>
  dispatch({ type: 'seat_move', convId, seatId, delta })
export const removeSeat = (convId: string, seatId: string): void => dispatch({ type: 'seat_remove', convId, seatId })
export const setMode = (convId: string, change: Partial<ModeConfig>): void => dispatch({ type: 'mode_set', convId, change })
/** 進め方を選ぶ（その進め方に要る数の席が、用意される） */
export const chooseMode = (convId: string, choice: ModeChoice): void => dispatch({ type: 'mode_choose', convId, choice })
export const setBudget = (convId: string, budgetUsd: number): void => dispatch({ type: 'budget_set', convId, budgetUsd })
/** 0.6.14：この会話だけの上限（-1 は無制限・null は設定のとおり） */
export const setConvLimits = (convId: string, patch: Partial<Record<LimitKey, number | null>>): void => dispatch({ type: 'limits_set', convId, patch })
export const closeWatch = (convId: string, runId: string): void => dispatch({ type: 'watch_close', convId, runId })
/** 承認待ちの道具を、許す／断る（always は、これからは、たずねずに動かしてよい） */
export const decideTool = (convId: string, approvalId: string, allow: boolean, always = false): void =>
  dispatch({ type: 'tool_decide', convId, approvalId, allow, ...(always ? { always: true } : {}) })

export const send = (convId: string, text: string, attachments?: AttachmentRef[]): void =>
  dispatch({ type: 'send', convId, text, ...(attachments?.length ? { attachments } : {}) })

// ---- 添付と作業場所（PC の画面から Rust に直接頼む。コアには、結果の控えだけを伝える） ----

let filesApi: FilesApi | undefined
const NOTHING: PickResult = { attached: [], skipped: [] }

/** 添付を選べる環境か */
export const canAttach = (): boolean => !!filesApi
/** 作業場所を選べる環境か（デスクトップアプリだけ） */
export const canPickWorkspace = (): boolean => !!filesApi?.workspaces
/** 作業場所を、一覧から名前で選ぶ環境か（サーバーにつないでいるとき） */
export const canChooseWorkspace = (): boolean => !!filesApi?.workspaces && !!filesApi.workspaceChoices && !!filesApi.chooseWorkspace
export const workspaceChoices = (): Promise<{ name: string; git: boolean }[]> => filesApi?.workspaceChoices?.() ?? Promise.resolve([])
export const workspaceName = (convId: string): Promise<string | null> => filesApi?.workspaceName?.(convId) ?? Promise.resolve(null)
export async function chooseWorkspace(convId: string, name: string | null): Promise<void> {
  await filesApi?.chooseWorkspace?.(convId, name)
}
export const pickFiles = (convId: string): Promise<PickResult> => filesApi?.pickFiles(convId) ?? Promise.resolve(NOTHING)
export const discardAttachment = (convId: string, id: string): void => void filesApi?.discard(convId, id).catch(() => undefined)
export const workspaceFiles = (convId: string): Promise<string[]> => filesApi?.workspaceFiles(convId) ?? Promise.resolve([])
export const attachFromWorkspace = (convId: string, paths: string[]): Promise<PickResult> =>
  filesApi?.attachFromWorkspace(convId, paths) ?? Promise.resolve(NOTHING)

/** フォルダを選んで、その会話の作業場所にする。決まったら、コアに読み直してもらう */
export async function pickWorkspace(convId: string): Promise<WorkspaceInfo | null> {
  const info = (await filesApi?.pickWorkspace(convId)) ?? null
  dispatch({ type: 'workspace_sync', convId })
  return info
}

export async function clearWorkspace(convId: string): Promise<void> {
  await filesApi?.clearWorkspace(convId)
  dispatch({ type: 'workspace_sync', convId })
}
// ---- コーディングエージェント ----
// 登録と「エージェントの決まり」は、PC の画面から Rust に直接頼む。実行・取り込み・復帰は、コマンドとしてコアに送る。

let agentAdmin: AgentAdminApi | undefined
let mcpAdmin: McpAdminApi | undefined

/** 0.6.17：作業場所の中のターミナル（PC の画面だけ） */
export const terminalApi = (): TerminalApi | undefined => agentAdmin?.terminal

// ---- 外のサービス（MCP）。PC の画面から、Rust に直接頼む（鍵・トークンを、コマンドとイベントの経路に通さないため） ----

/** この画面から、サーバーを足す・外すことができるか */
export const canManageMcp = (): boolean => !!mcpAdmin
export const addMcpServer = (server: NewMcpServer): Promise<McpServerView[]> => mcpAdmin?.add(server) ?? Promise.resolve([])
export const removeMcpServer = (id: string): Promise<McpServerView[]> => mcpAdmin?.remove(id) ?? Promise.resolve([])
export const setMcpEnabled = (id: string, enabled: boolean): Promise<McpServerView[]> => mcpAdmin?.setEnabled(id, enabled) ?? Promise.resolve([])
export const setMcpTool = (id: string, tool: string, enabled: boolean): Promise<McpServerView[]> => mcpAdmin?.setTool(id, tool, enabled) ?? Promise.resolve([])
export const setMcpReadOnly = (id: string, on: boolean): Promise<McpServerView[]> => mcpAdmin?.setReadOnly(id, on) ?? Promise.resolve([])
export const connectMcp = (id: string): Promise<McpServerView[]> => mcpAdmin?.connect(id) ?? Promise.resolve([])
export const loginMcp = (id: string): Promise<McpServerView[]> => mcpAdmin?.login(id) ?? Promise.resolve([])
export const logoutMcp = (id: string): Promise<McpServerView[]> => mcpAdmin?.logout(id) ?? Promise.resolve([])
export const pickMcpFolder = (): Promise<string | null> => mcpAdmin?.pickFolder?.() ?? Promise.resolve(null)

// ---- 画像 ----

export const imageViewKey = (convId: string, imageId: string): string => `${convId}/${imageId}`
/** 画像を、大きく開く（元の大きさのものを、コアに頼む。届くまでは、小さい写しを見せる） */
export function openImage(convId: string, imageId: string): void {
  set({ imageOpen: { convId, imageId } })
  if (!get().imageViews[imageViewKey(convId, imageId)]) dispatch({ type: 'image_view', convId, imageId })
}
export const closeImage = (): void => set({ imageOpen: null })

// ---- 書き出し（ファイルに保存する） ----

let fileSaver: ((name: string, data: Uint8Array) => Promise<string | null>) | undefined

/**
 * ファイルとして保存する。PC のアプリでは、保存先を選ぶ画面が出る。保存した場所を返す（やめたら、null）。
 * ブラウザ（開発時・スマホの画面）では、ブラウザの「ダウンロード」を使う（場所は、分からないので、空の文字を返す）
 */
export async function saveFile(name: string, data: string | Uint8Array, type: string): Promise<string | null> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  if (fileSaver) return fileSaver(name, bytes)
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return ''
}

// ---- 文書と表 ----

/** 会話の横に、文書・表を開く（docId が list なら、一覧。null なら、閉じる） */
export const openDoc = (convId: string, docId: string | null): void =>
  set((s) => {
    const { [convId]: _old, ...rest } = s.docView
    return { docView: docId ? { ...rest, [convId]: docId } : rest }
  })
export const newDoc = (convId: string, kind: 'doc' | 'sheet'): void => dispatch({ type: 'doc_new', convId, kind })
export const saveDoc = (convId: string, docId: string, change: { content?: string; title?: string }): void => dispatch({ type: 'doc_save', convId, docId, ...change })
export const restoreDoc = (convId: string, docId: string, rev: number): void => dispatch({ type: 'doc_restore', convId, docId, rev })
export const removeDoc = (convId: string, docId: string): void => dispatch({ type: 'doc_remove', convId, docId })

// ---- 記憶 ----

let memoryFolder: (() => void) | undefined
export const openMemory = (open: boolean): void => {
  set({ memoryOpen: open })
  // 開くたびに、メモを読み直してもらう（人が、ファイルを手で直しているかもしれない）
  if (open) dispatch({ type: 'memory_reload' })
}
export const canOpenMemoryFolder = (): boolean => !!memoryFolder
export const openMemoryFolder = (): void => memoryFolder?.()
export const reloadMemory = (): void => dispatch({ type: 'memory_reload' })
export const addMemoryItem = (scope: string, text: string, convId?: string): void => dispatch({ type: 'memory_add', scope, text, ...(convId ? { convId } : {}) })
export const editMemoryItem = (scope: string, id: string, text: string): void => dispatch({ type: 'memory_edit', scope, id, text })
export const removeMemoryItem = (scope: string, id: string): void => dispatch({ type: 'memory_remove', scope, id })
export const clearMemory = (scope?: string): void => dispatch({ type: 'memory_clear', ...(scope ? { scope } : {}) })
export const useMemoryIn = (convId: string, on: boolean): void => dispatch({ type: 'memory_use', convId, on })
/** 0.5.6：その会話で「動かして確かめる」をするか（既定はする） */
export const usePlayCheckIn = (convId: string, on: boolean): void => dispatch({ type: 'play_check_use', convId, on })
/** 0.6.0：「前の実行を取り込みますか？」に答える */
export const chooseIntegrate = (convId: string, choice: 'integrate' | 'continue' | 'cancel'): void => dispatch({ type: 'send_choice', convId, choice })
export const dropMemoryFrom = (convId: string, id: string): void => dispatch({ type: 'memory_drop', convId, id })

const NO_COMMANDS: WorkspaceCommands = { allowed: [] }

/** エージェントを登録できる環境か（デスクトップアプリと、開発時の疑似エージェント） */
export const canManageAgents = (): boolean => !!agentAdmin
/** エージェントの登録と、決まりの変更を、この画面からできるか（サーバーにつないでいるときは、見るだけ） */
export const canEditAgents = (): boolean => !!agentAdmin && !agentAdmin.readOnly
export const discoverAgents = (): Promise<{ candidates: AgentInfo[]; registered: AgentInfo[] }> =>
  agentAdmin?.discover() ?? Promise.resolve({ candidates: [], registered: [] })
export const registerAgent = (kind: AgentKind, program: string): Promise<AgentInfo[]> => agentAdmin?.register(kind, program) ?? Promise.resolve([])
export const unregisterAgent = (kind: AgentKind): Promise<AgentInfo[]> => agentAdmin?.unregister(kind) ?? Promise.resolve([])
/** Windows で、WSL に入っている Linux の状態（使えない環境では、空） */
export const wslStatus = (): Promise<WslStatus[]> => agentAdmin?.wslStatus?.() ?? Promise.resolve([])
/** node の場所（指定と、いま見つかる場所）。使えない環境では null */
export const agentTools = (): Promise<ToolsView | null> => agentAdmin?.tools?.() ?? Promise.resolve(null)
export const setNodePath = (path: string | null): Promise<ToolsView | null> => agentAdmin?.setNodePath?.(path) ?? Promise.resolve(null)
export const setGoogleAppKey = (enabled: boolean): Promise<ToolsView | null> => agentAdmin?.setGoogleAppKey?.(enabled) ?? Promise.resolve(null)
export const setAgyApiKey = (enabled: boolean): Promise<ToolsView | null> => agentAdmin?.setAgyApiKey?.(enabled) ?? Promise.resolve(null)
/** 0.6.4（A）：これより大きいファイルは、git に入れない（MB） */
export const setLargeLimit = (mb: number): Promise<ToolsView | null> => agentAdmin?.setLargeLimit?.(mb) ?? Promise.resolve(null)
/** 0.6.4（A）：git に入れなかった大きいファイルを、作業場所の .gitignore に足す（PC の画面から、人が押したときだけ） */
export const ignoreLargeFiles = (convId: string, paths: string[]): Promise<string[]> => agentAdmin?.ignoreLarge?.(convId, paths) ?? Promise.resolve([])
export const setAgentAppKey = (kind: AgentKind, enabled: boolean): Promise<ToolsView | null> => agentAdmin?.setAgentAppKey?.(kind, enabled) ?? Promise.resolve(null)
/** 0.6.7（C）：データの大きさと、古い実行の記録を消す（デスクトップ版の画面からだけ） */
export const dataAdmin = (): DataAdminApi | undefined => (agentAdmin && !agentAdmin.readOnly ? agentAdmin.data : undefined)
/** 0.6.40：ほかの AI から操作する MCP（PC のアプリの画面だけ） */
export const controlAdmin = (): ControlAdminApi | undefined => (agentAdmin && !agentAdmin.readOnly ? agentAdmin.control : undefined)
/** 0.6.20：前の版のデータの引き継ぎ（PC 版だけ） */
export const previousDataApi = (): PreviousDataApi | undefined => dataAdmin()?.previous
/** 0.6.0（B）：内蔵ブラウザ（使えない環境では null） */
export const canUseBrowser = (): boolean => !!agentAdmin?.browser && !agentAdmin.readOnly
export const browserStatus = (): Promise<BrowserView | null> => agentAdmin?.browser?.status() ?? Promise.resolve(null)
/** 使えるようにする・やめる。Rust の設定と、エンジンが読む設定の写しを、両方そろえる */
export async function setBrowserEnabled(enabled: boolean): Promise<BrowserView | null> {
  const view = (await agentAdmin?.browser?.setEnabled(enabled)) ?? null
  if (view) updateSettings({ builtinBrowser: view.enabled })
  return view
}
export const browserOpen = (url: string): Promise<BrowserView | null> => agentAdmin?.browser?.open(url) ?? Promise.resolve(null)
export const browserTab = (tab: string, action: 'show' | 'stop' | 'resume' | 'close'): Promise<BrowserView | null> => agentAdmin?.browser?.tab(tab, action) ?? Promise.resolve(null)
export const browserForget = (clearData: boolean): Promise<BrowserView | null> => agentAdmin?.browser?.forget(clearData) ?? Promise.resolve(null)
/** 0.6.1（A）：AI のタブからの送信に答える */
export const browserSend = (id: string, allow: boolean, site: boolean): Promise<BrowserView | null> => agentAdmin?.browser?.send(id, allow, site) ?? Promise.resolve(null)
export const browserSendBackground = (tab: string, quiet: boolean): Promise<BrowserView | null> => agentAdmin?.browser?.sendBackground(tab, quiet) ?? Promise.resolve(null)
/** 0.6.24：デザインモード（人のタブで、ページの部品を選ぶ） */
export const canPick = (): boolean => canUseBrowser() && !!agentAdmin?.browser?.pick
/** 0.6.24：アプリの窓を左半分に、そのタブの窓を右半分に置く */
export const browserTile = (tab: string): Promise<void> => agentAdmin?.browser?.tile?.(tab) ?? Promise.resolve()
export const canTile = (): boolean => canUseBrowser() && !!agentAdmin?.browser?.tile
export const browserPick = (tab: string, action: 'start' | 'poll' | 'stop'): Promise<PickView | null> => agentAdmin?.browser?.pick?.(tab, action) ?? Promise.resolve(null)
/** 0.6.1（A）：人に聞く送信が変わったら知らせる（PC の画面だけ） */
export const onBrowserChanged = (listener: () => void): void => agentAdmin?.browser?.onChanged(listener)
/** 登録してある CLI の、ログインの状態（契約で動く席）。0.6.56：kind を渡すと、その CLI だけ */
export const cliStatus = (kind?: AgentKind): Promise<CliStatus[]> => agentAdmin?.cliStatus?.(kind) ?? Promise.resolve([])

let firstSeatTried = false
/**
 * 0.6.1（ISSUES 246）：初めて使うとき、ログインしてある契約の CLI があれば、それを最初の席にする（1回だけ。席を選んだことがあれば、何もしない）。
 * CLI の確かめるコマンドは、ログインしているかと種類だけを読む（中身は返さない）
 */
export async function pickFirstSeat(): Promise<void> {
  if (firstSeatTried || !agentAdmin?.cliStatus || agentAdmin.readOnly) return
  firstSeatTried = true
  const before = get()
  if (!pristineFirstConversation(before.conversations, before.settings)) return
  let kind = firstCliSeat(await cliStatus().catch(() => []))
  // まだ CLI を登録していなければ：PC に入っているものを探し、契約の席にできる CLI を1つずつ登録して、ログインしていれば使う。
  // ログインしていなかったものは、登録を外す（探して見つけた場所を記録するだけ。CLI は入れない・ログインしない）
  if (!kind && agentAdmin.discover && agentAdmin.register && agentAdmin.unregister) {
    const found = await agentAdmin.discover().catch(() => undefined)
    const registered = new Set((found?.registered ?? []).map((a) => a.kind))
    for (const want of CLI_SEAT_KINDS) {
      const candidate = found?.candidates.find((a) => a.kind === want)
      if (!candidate || registered.has(want)) continue
      const ok = await agentAdmin.register(want, candidate.program).then(
        () => true,
        () => false,
      )
      if (!ok) continue
      const status = await cliStatus().catch(() => [])
      if (firstCliSeat(status.filter((s) => s.kind === want))) {
        kind = want
        break
      }
      await agentAdmin.unregister(want).catch(() => undefined)
    }
  }
  if (!kind) return
  // 確かめているあいだに、人が席を選んでいたら、変えない
  const now = get()
  const conv = pristineFirstConversation(now.conversations, now.settings)
  if (conv) updateSeat(conv.id, conv.seats[0].id, { providerId: CLI_PROVIDER_ID, modelId: kind })
}
/** その CLI のログインのコマンドを、新しいターミナルで開く（ログインそのものは、利用者がする） */
export const cliLogin = (kind: AgentKind): Promise<void> => agentAdmin?.cliLogin?.(kind) ?? Promise.resolve()
/** 0.6.58：確かめるコマンドが無い CLI（GitHub Copilot CLI）が動くかを、1回だけ聞いて確かめる */
export const cliTry = (kind: AgentKind): Promise<CliTry> => agentAdmin?.cliTry?.(kind) ?? Promise.resolve({ ok: false, reason: 'failed' })
/** 0.6.41：入っていない CLI を、公式の入れ方で、新しいターミナルで入れる（人が押したときだけ） */
export const cliInstall = (kind: AgentKind): Promise<void> => agentAdmin?.cliInstall?.(kind) ?? Promise.resolve()
/** 0.6.41：この PC で使える、公式の入れ方の1行（種類ごと） */
export const cliInstallLines = (): Promise<{ kind: string; command: string }[]> => agentAdmin?.cliInstallLines?.() ?? Promise.resolve([])
export const workspaceCommands = (convId: string): Promise<WorkspaceCommands> => agentAdmin?.commands(convId) ?? Promise.resolve(NO_COMMANDS)
/** この作業場所の秘密を、登録・消すことができる画面か（デスクトップ版の画面だけ） */
export const canEditSecrets = (): boolean => canEditAgents() && !!agentAdmin?.setSecret
/** 0.6.17：共有の設定（.multiaichat/workspace.json）。使えない環境では null */
export const workspaceShared = (convId: string): Promise<SharedView | null> => agentAdmin?.shared?.(convId) ?? Promise.resolve(null)
export async function approveWorkspaceShared(convId: string, hash: string): Promise<SharedView | null> {
  if (!agentAdmin?.approveShared) return null
  const view = await agentAdmin.approveShared(convId, hash)
  dispatch({ type: 'workspace_sync', convId })
  return view
}
export async function saveWorkspaceShared(convId: string, config: SharedConfig): Promise<SharedView | null> {
  if (!agentAdmin?.saveShared) return null
  const view = await agentAdmin.saveShared(convId, config)
  dispatch({ type: 'workspace_sync', convId })
  return view
}
/** この作業場所の秘密を登録する。値は Rust 側で OS の保存領域へ入れ、画面には返らない。コアに作業場所を読み直してもらう */
export async function setWorkspaceSecret(convId: string, name: string, value: string): Promise<WorkspaceCommands> {
  if (!agentAdmin?.setSecret) return NO_COMMANDS
  const saved = await agentAdmin.setSecret(convId, name, value)
  dispatch({ type: 'workspace_sync', convId })
  return saved
}
export async function deleteWorkspaceSecret(convId: string, name: string): Promise<WorkspaceCommands> {
  if (!agentAdmin?.deleteSecret) return NO_COMMANDS
  const saved = await agentAdmin.deleteSecret(convId, name)
  dispatch({ type: 'workspace_sync', convId })
  return saved
}
/** 子プロセスに渡す、この PC の環境変数の一覧（名前だけ）。使えない環境では null */
export const envNames = (): Promise<EnvView | null> => agentAdmin?.envNames?.() ?? Promise.resolve(null)
export const setEnvPolicy = (block: string[], allow: string[]): Promise<EnvView | null> => agentAdmin?.setEnvPolicy?.(block, allow) ?? Promise.resolve(null)
/** 作ったものを開く：この PC で動かせる画面か（デスクトップ版の画面だけ。サーバーやスマホにつないでいるときは、出さない） */
export const canPlay = (): boolean => !!agentAdmin && !agentAdmin.readOnly && !!agentAdmin.playFolder
/** 作ったものを開く：作業用のコピーのフォルダを開く */
export const openPlayFolder = (runId: string, taskId: string): void => void agentAdmin?.playFolder?.(runId, taskId).catch(() => undefined)
/** 作ったものを開く：この作業場所で動かすことに同意する（コアが作業場所を読み直して、待っていたものを動かす） */
export async function allowPlay(convId: string): Promise<void> {
  if (!agentAdmin) return
  const current = await agentAdmin.commands(convId)
  await saveWorkspaceCommands(convId, { ...current, play: true })
}

/** 「エージェントの決まり」を保存する。同意が変わるので、コアに作業場所を読み直してもらう */
export async function saveWorkspaceCommands(convId: string, commands: WorkspaceCommands): Promise<WorkspaceCommands> {
  if (!agentAdmin) return NO_COMMANDS
  const saved = await agentAdmin.setCommands(convId, commands)
  dispatch({ type: 'workspace_sync', convId })
  return saved
}

export const integrateRun = (convId: string, runId: string): void => dispatch({ type: 'agent_integrate', convId, runId })
/** 0.6.13：自動で取り込んだものを、取り消す・自動の結果の知らせを閉じる・その会話で、自動で取り込むか */
export const undoAutoIntegration = (convId: string, runId: string): void => dispatch({ type: 'agent_undo_integrate', convId, runId })
export const closeAutoNotice = (convId: string, runId: string): void => dispatch({ type: 'auto_notice_close', convId, runId })
export const useAutoIntegrateIn = (convId: string, on: boolean): void => dispatch({ type: 'auto_integrate_use', convId, on })
/** 0.6.0（D）：PR にする・送り直す（送るのは、この押したときだけ） */
export const pushPr = (convId: string, runId: string): void => dispatch({ type: 'pr_push', convId, runId })
export const refreshPr = (convId: string, runId: string): void => dispatch({ type: 'pr_refresh', convId, runId })
export const fixPr = (convId: string, runId: string, seatId: string): void => dispatch({ type: 'pr_fix', convId, runId, seatId })
/** 開いたもの：止める・直してほしいことを添えて差し戻す（0.6.16 から、開くのはチャットで頼んだときだけ） */
export const playStop = (convId: string, runId: string, key: string): void => dispatch({ type: 'play_stop', convId, runId, key })
export const playSendBack = (convId: string, runId: string, taskId: string, notes: string): void => dispatch({ type: 'play_send_back', convId, runId, taskId, notes })
/** 0.6.0（C）：差分の行に、コメントを付ける・下書きを外す・コメントを付けて差し戻す */
export const addDiffComment = (convId: string, runId: string, taskId: string, add: { file: string; line: number; side: 'new' | 'old'; context: string; lineText?: string; text: string }): void =>
  dispatch({ type: 'diff_comment', convId, runId, taskId, add })
export const removeDiffComment = (convId: string, runId: string, taskId: string, id: string): void => dispatch({ type: 'diff_comment', convId, runId, taskId, remove: id })
export const sendBackComments = (convId: string, runId: string, taskId: string): void => dispatch({ type: 'diff_send_back', convId, runId, taskId })
/** 0.6.0（E）：作業用のコピーを、公式のアプリで開く（PC の画面だけ）・戻ったら、変更を読み直す */
export const canOpenIn = (): boolean => !!agentAdmin && !agentAdmin.readOnly && !!agentAdmin.openIn
export const openWorktreeIn = (runId: string, taskId: string, app: 'vscode' | 'claude'): Promise<void> => agentAdmin?.openIn?.(runId, taskId, app) ?? Promise.resolve()
export const rereadTask = (convId: string, runId: string, taskId: string): void => dispatch({ type: 'task_reread', convId, runId, taskId })
/** 0.6.0（A）：席に話しかける・全体でマネージャーに話しかける・マネージャーが出した書き直しに答える */
export const messageSeat = (convId: string, seatId: string, text: string, now: boolean): void => dispatch({ type: 'seat_message', convId, seatId, text, ...(now ? { now: true } : {}) })
/** 0.6.35：その席の作業者の会話を、ターミナルで引き継ぐ・AI に戻す・ターミナルを開き直す */
export const handoverSeat = (convId: string, seatId: string): void => dispatch({ type: 'seat_handover', convId, seatId })
export const handbackSeat = (convId: string, seatId: string, text: string): void => dispatch({ type: 'seat_handback', convId, seatId, ...(text.trim() ? { text } : {}) })
export const reopenHandover = (convId: string, seatId: string): void => dispatch({ type: 'seat_handover_reopen', convId, seatId })
export const talkToManager = (convId: string, text: string): void => dispatch({ type: 'manager_message', convId, text })
/** 0.6.36：作業中の入力欄。「終わったら送る」に足す・取り消す・「いま伝える」 */
export const queueMessage = (convId: string, text: string): void => dispatch({ type: 'queue_add', convId, text })
export const unqueueMessage = (convId: string, id: string): void => dispatch({ type: 'queue_remove', convId, id })
export const steerNow = (convId: string, text: string): void => dispatch({ type: 'steer', convId, text })
export const decideAmend = (convId: string, runId: string, approve: boolean): void => dispatch({ type: 'amend_decide', convId, runId, approve })
/** 開いたもの：書き換わった台本を確かめたので、秘密を渡して、動かし直す */
export const playSecretsOk = (convId: string, runId: string, key: string): void => dispatch({ type: 'play_secrets_ok', convId, runId, key })
/** 0.6.15：作業場所そのもの（取り込んだあと）を開いたもの：止める・秘密を渡して動かし直す（0.6.16 から、画面からは開かない） */
export const wsPlayStop = (convId: string): void => dispatch({ type: 'ws_play', convId, action: 'stop' })
export const wsPlaySecretsOk = (convId: string): void => dispatch({ type: 'ws_play_secrets_ok', convId })
export const keepRun = (convId: string, runId: string): void => dispatch({ type: 'agent_keep', convId, runId })
export const discardRun = (convId: string, runId: string): void => dispatch({ type: 'agent_discard', convId, runId })
/** 0.6.24：決まった時間に動かす（null は、やめる） */
// 0.8.46：scheduleId が無ければ、新しい予定を足す
export const setSchedule = (convId: string, scheduleId: string | undefined, schedule: ScheduleInput | null): void =>
  dispatch(scheduleId ? { type: 'schedule_set', convId, scheduleId, schedule } : { type: 'schedule_set', convId, add: true, schedule })
export const runScheduleNow = (convId: string, scheduleId: string): void => dispatch({ type: 'schedule_run', convId, scheduleId })
export const setWatch = (convId: string, watch: WatchInput | null): void => dispatch({ type: 'watch_set', convId, watch })
export const checkWatchNow = (convId: string): void => dispatch({ type: 'watch_check', convId })
export const markAwaySeen = (runs: { convId: string; runId: string }[]): void => dispatch({ type: 'away_seen', runs })
export const setPrAutoFix = (convId: string, runId: string, seatId: string | null, max?: number): void => dispatch({ type: 'pr_autofix', convId, runId, seatId, ...(max ? { max } : {}) })
/** 0.6.24：Issue の一覧を頼む（届いたら issueView に入る）・1つを選ぶ（届いたら入力欄に入る）・閉じる */
export function requestIssues(convId: string): void {
  useApp.setState({ issueView: { convId, loading: true } })
  dispatch({ type: 'issue_list', convId })
}
export function requestIssue(convId: string, issueNumber: number): void {
  useApp.setState((s) => ({ issueView: { convId, loading: true, items: s.issueView?.items } }))
  dispatch({ type: 'issue_read', convId, number: issueNumber })
}
export const closeIssues = (): void => useApp.setState({ issueView: null })
/** 差分の全体か、全部のログを、コアに送ってもらう（届いたら agentViews に入る） */
export const requestAgentView = (convId: string, runId: string, taskId: string, what: 'diff' | 'log'): void =>
  dispatch({ type: 'agent_view', convId, runId, taskId, what })
/** 「効果を測る」を始める（費用の目安を見せて確かめるのは、画面の側） */
export const startCompare = (convId: string, text: string): void => dispatch({ type: 'compare_start', convId, text })
export const recoverTask = (convId: string, taskId: string, choice: RecoveryChoice): void => dispatch({ type: 'task_recover', convId, taskId, choice })
export const resumeRun = (convId: string): void => dispatch({ type: 'run_resume', convId })

export const stop = (convId: string): void => dispatch({ type: 'stop', convId })
/** 計画を編集する。もとにした版を添える（ほかの画面が、先に変えていたら、受け付けられない） */
export const editPlan = (convId: string, plan: Plan): void => {
  const run = get().conversations.find((c) => c.id === convId)?.runs.find((r) => r.status === 'awaiting_approval')
  dispatch({ type: 'plan_edit', convId, plan, base: run?.planRev ?? 0 })
}

/** ほかの画面（PC とスマホ）が、同じ会話を変えたことの知らせを、閉じる */
export const dismissEditNotice = (): void => set({ editNotice: null })

/** いま、この画面で、文字を入力している途中か（入力欄に、カーソルがある） */
function isEditing(): boolean {
  if (typeof document === 'undefined') return false
  const tag = document.activeElement?.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}
export const approvePlan = (convId: string): void => dispatch({ type: 'plan_approve', convId })
export const regeneratePlan = (convId: string): void => dispatch({ type: 'plan_regenerate', convId })
export const cancelPlan = (convId: string): void => dispatch({ type: 'run_cancel', convId })
export const decideTask = (convId: string, taskId: string, decision: UnverifiedDecision): void =>
  dispatch({ type: 'task_decide', convId, taskId, decision })
/** 止めて見る作業への判断（続ける／意見を添えて差し戻す／残りの計画を変えて続ける） */
export const decideCheckpoint = (
  convId: string,
  taskId: string,
  action: 'continue' | 'redo' | 'replan' | 'grant' | 'deny' | 'secrets_ok' | 'secrets_skip',
  extra: { notes?: string; tasks?: { id: string; instruction?: string; doneCriteria?: string }[] } = {},
): void => dispatch({ type: 'checkpoint_decide', convId, taskId, action, ...extra })
/** 新しい「並列」：終わった作業を、あとから別の会社にレビューしてもらう（cross）／マネージャーに任せる（manager） */
export const reviewLater = (convId: string, runId: string, taskId: string, kind: 'cross' | 'manager'): void => dispatch({ type: 'task_later', convId, runId, taskId, kind })
/** 作業ノートの1つの欄を、人が直す */
export const editNote = (convId: string, section: NoteSection, text: string): void => dispatch({ type: 'note_edit', convId, section, text })
export const setNoteInRepo = (convId: string, inRepo: boolean): void => dispatch({ type: 'note_repo', convId, inRepo })

export const updateSettings = (patch: Partial<Settings>): void => dispatch({ type: 'settings_update', patch })
export const loadModels = (providerId: string): void => dispatch({ type: 'models_reload', providerId })
/** 0.6.31：page を渡すと、その項目を開く（渡さないと、前に開いていた項目） */
export const openSettings = (open: boolean, page?: SettingsPage): void => set(page ? { settingsOpen: open, settingsPage: page } : { settingsOpen: open })
export const openSettingsPage = (page: SettingsPage): void => set({ settingsPage: page })
/** 0.6.59：API キーのページを開き、その会社のキーの欄を出す */
export const openKeySettings = (providerId?: string): void => set({ settingsOpen: true, settingsPage: 'keys', keyReveal: providerId ?? '' })

/** 「契約だけで始める」：API キーを使わずに、席を組む */
export const startWithSubscription = (convId: string, template: 'single' | 'team'): void => dispatch({ type: 'subscription_start', convId, template })
export const applyTemplate = (convId: string, templateId: string): void =>
  dispatch({ type: 'template_apply', convId, templateId })
export const switchSeat = (convId: string, seatId: string): void => dispatch({ type: 'seat_switch', convId, seatId })
export const undoSeatSwitch = (convId: string, seatId: string): void => dispatch({ type: 'seat_switch_undo', convId, seatId })
export const retryViaOpenRouter = (convId: string, entryId: string): void => dispatch({ type: 'retry_via_openrouter', convId, entryId })
export const summarize = (convId: string): void => dispatch({ type: 'summarize', convId })
export const redoEntry = (convId: string, entryId: string): void => dispatch({ type: 'entry_redo', convId, entryId })
/** 0.6.17：巻き戻し（その発言のあとを畳み、ファイルをその時点に戻す）・戻すのをやめる・作業ごとの巻き戻し */
export const rewindHere = (convId: string, entryId: string): void => dispatch({ type: 'rewind', convId, entryId })
export const undoRewind = (convId: string, rewindId: string): void => dispatch({ type: 'rewind_undo', convId, rewindId })
export const rewindTaskTo = (convId: string, runId: string, taskId: string, seq: number): void => dispatch({ type: 'task_rewind', convId, runId, taskId, seq })
export const undoTaskRewind = (convId: string, runId: string, taskId: string): void => dispatch({ type: 'task_rewind_undo', convId, runId, taskId })
export const refreshNow = (): void => dispatch({ type: 'refresh' })
export const dismissNews = (): void => dispatch({ type: 'news_dismiss' })
export const toggleFavorite = (providerId: string, modelId: string): void =>
  dispatch({ type: 'favorite_toggle', providerId, modelId })

/** 各社の決まったページ（残高の追加など）を、既定のブラウザで開く */
export const openExternal = (url: string): void => keyApi?.openUrl(url)

/** 返事の中のリンクや、検索の出典を開く。宛先を見せて、確かめてから開く（https だけ） */
export function openLink(url: string): void {
  if (!/^https:\/\//i.test(url)) return
  if (typeof window !== 'undefined' && !window.confirm(t.links.confirm(url))) return
  keyApi?.openLink(url)
}

/** Google の検索の宛先か（「検索の候補」から開いてよい宛先）。Rust 側でも、同じことを確かめる */
export function isSearchSuggestionUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && ['www.google.com', 'google.com', 'vertexaisearch.cloud.google.com'].includes(parsed.hostname)
  } catch {
    return false
  }
}

/**
 * Google の「検索の候補」を開く。Google の規約で、押したら、あいだに何もはさまずに、検索結果のページを開くことになっているので、
 * ここでは確かめの画面を出さない。そのかわり、開くのは、Google の検索の宛先だけ
 */
export function openSearchSuggestion(url: string): void {
  if (isSearchSuggestionUrl(url)) keyApi?.openSuggestion?.(url)
}

// ---- アプリ本体の更新（この PC の画面だけの操作） ----

/** 見つかっている更新を入れて、アプリを起動し直す */
export const installUpdate = (): void => void updates?.install()
export const checkUpdateNow = (): void => void updates?.checkNow()

// ---- キーの管理（この PC の画面から Rust に直接頼む。コマンドとイベントの経路は通さない） ----

export async function refreshKeyStatus(): Promise<void> {
  if (!keyApi) return
  try {
    set({ keyStatus: await keyApi.status() })
  } catch {
    // 取得できなければ、前の表示のままにする
  }
}

export const keys = (): KeyApi => {
  if (!keyApi) throw new Error('not connected')
  return keyApi
}

/** どのエンジンにも、つないでいない状態にする（スマホ版で、つなぎ先を選ぶ前の画面に戻るとき） */
export function disconnectClient(): void {
  connection++
  transport = null
  filesApi = undefined
  agentAdmin = undefined
  lastSeq = null
  pendingDeltas = []
  clearTimeout(flushTimer)
  flushTimer = undefined
  set({ ...EMPTY_CORE, ...LOCAL_INITIAL, update: get().update, appVersion: get().appVersion })
}

/** テスト用：つなぐ前の状態に戻す */
export function resetClientForTest(): void {
  firstSeatTried = false
  transport = null
  keyApi = null
  agentAdmin = undefined
  filesApi = undefined
  connection = 0
  updates?.stop()
  updates = null
  lastSeq = null
  pendingDeltas = []
  clearTimeout(flushTimer)
  flushTimer = undefined
  set({ ...EMPTY_CORE, ...LOCAL_INITIAL })
}

export { get as getAppState }
