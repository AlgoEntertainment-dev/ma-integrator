import type { PlayPlatform, PlayView } from '../app/play'
import type { OpenProbe } from '../app/openByChat'
import { Channel, invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import type { Core } from '../app/core'
import type { LicenseApi, LicenseStatus, PlanList } from '../app/license'
import type {
  AgentAdminApi,
  AgentInfo,
  AgentPlatform,
  CorePlatform,
  EnvView,
  FilesApi,
  IntegrateOutcome,
  RevertOutcome,
  KeyApi,
  KeySetResult,
  KeyStatus,
  OwnMcp,
  PickResult,
  RereadOutcome,
  StorageAdapter,
  ToolsView,
  BrowserView,
  PickView,
  ControlView,
  DataSizeView,
  OldRecordsView,
  PreviousDataView,
  PrPrepared,
  Transport,
  WorkspaceCommands,
  SharedView,
  RewindItem,
  TerminalApi,
  TermOutput,
  TermView,
  WorkspaceInfo,
  WslStatus,
} from '../app/platform'
import type { AgentCommandResult, AgentRunResult, AttachmentRef, CliChatOutcome, CliSeatHost, CliStatus, FileExcerpt, IntegrationBuild, IntegrationCheck } from '../engine'
import type { McpAdminApi, McpPlatform, McpServerView } from '../app/mcp'
import type { CoreCommand, CoreEvent } from '../app/protocol'
import type { Conversation } from '../app/types'
import { BUNDLED_CATALOG } from '../catalog'
import { createProvider, providerMeta } from '../providers'
import { readCustomProviders } from '../providers/custom'
import type { FetchLike } from '../providers/http'
import { createImageClient } from '../providers/images'
import type { GenPlatform, GenRunResult } from '../app/generators'
import { modelViews, thumbnail, videoFrames } from './media'

// デスクトップアプリ（Tauri）での橋渡し。
// - 各社への通信は、Rust 側の中継（relay_fetch）に頼む。キーは Rust 側で付くので、ここにはキーが無い
// - 会話と設定は、Rust 側がアプリのデータ領域のファイルに保存する
// - 画面とコアのやり取り（コマンドとイベント）は、Rust を経由して運ぶ

// ---- 通信（中継） ----

type RelayEvent = { event: 'head'; data: { status: number } } | { event: 'chunk'; data: { text: string } } | { event: 'end' }

const abortError = (): DOMException => new DOMException('Aborted', 'AbortError')

/**
 * fetch と同じ形で使える、中継への出口。
 * 画面側が組み立てた要求（宛先・ヘッダー・本文）を Rust に渡し、応答をそのまま受け取る。
 * Rust 側は、接続先ごとの決まった宛先だけを許し、認証のヘッダーを自分で付ける。
 */
export function relayFetch(providerId: string): FetchLike {
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined
      if (signal?.aborted) return reject(abortError())
      const requestId = crypto.randomUUID()
      const encoder = new TextEncoder()
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined
      let settled = false
      let closed = false

      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
      })
      const fail = (err: unknown): void => {
        if (!settled) {
          settled = true
          reject(err)
        } else if (!closed) {
          closed = true
          controller?.error(err)
        }
      }
      const onAbort = (): void => {
        // 画面で停止したら、Rust 側の通信も切る
        void invoke('relay_cancel', { requestId }).catch(() => undefined)
        fail(abortError())
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const channel = new Channel<RelayEvent>()
      channel.onmessage = (message) => {
        if (message.event === 'head') {
          settled = true
          resolve(new Response(body, { status: message.data.status }))
        } else if (closed) {
          return
        } else if (message.event === 'chunk') {
          controller?.enqueue(encoder.encode(message.data.text))
        } else {
          // 本文の終わり。コマンドの戻り値は断片より先に届くことがあるので、終わりはこの合図で知る
          closed = true
          controller?.close()
        }
      }

      invoke('relay_fetch', {
        request: {
          provider: providerId,
          method: init?.method ?? 'GET',
          url,
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: typeof init?.body === 'string' ? init.body : null,
        },
        requestId,
        onEvent: channel,
      })
        .catch((err) => fail(signal?.aborted ? abortError() : new Error(String(err))))
        .finally(() => signal?.removeEventListener('abort', onAbort))
    })
}

// ---- 保存 ----

const storage: StorageAdapter = {
  async load() {
    return invoke<{ conversations: Conversation[]; settings: unknown }>('storage_load')
  },
  saveConversation: (conversation) => invoke('storage_save_conversation', { conversation }),
  deleteConversation: (id) => invoke('storage_delete_conversation', { id }),
  saveSettings: (settings) => invoke('storage_save_settings', { settings }),
  loadBlob: (name) => invoke('storage_load_blob', { name }),
  saveBlob: (name, value) => invoke('storage_save_blob', { name, value }),
}

// ---- キー ----

const KEYS_CHANGED = 'keys:changed'

export const tauriKeyApi: KeyApi = {
  status: () => invoke<KeyStatus>('key_status'),
  async set(providerId, key): Promise<KeySetResult> {
    const meta = providerMeta(providerId)
    if (!meta?.keyCheck) return { ok: false, reason: 'unknown_provider' }
    try {
      // 疎通確認の要求（宛先とヘッダー）は画面側で組み立てる。キーは Rust 側が付けて送り、通ったら保存する
      const result = await invoke<{ status: KeyStatus; check: 'ok' | 'unverified'; detail: string }>('key_set', {
        provider: providerId,
        key,
        check: { provider: providerId, method: meta.keyCheck.method, url: meta.keyCheck.url, headers: meta.keyCheck.headers, body: null },
      })
      return result.check === 'ok'
        ? { ok: true, status: result.status, check: 'ok' }
        : { ok: true, status: result.status, check: 'unverified', detail: result.detail }
    } catch (err) {
      return { ok: false, reason: String(err) }
    }
  },
  remove: (providerId) => invoke<KeyStatus>('key_delete', { provider: providerId }),
  // 0.6.45：URL とキーの確かめは、Rust の側（そのキーで /models を1回読む）
  async addCustom({ label, baseUrl, preset, format, auth, models, catalog, key }) {
    try {
      const result = await invoke<{ status: KeyStatus; check: string; detail: string }>('custom_provider_add', {
        provider: { label, baseUrl, preset: preset ?? null, format, auth, models },
        catalog,
        key,
      })
      return { ok: true, status: result.status, id: result.detail, verified: result.check === 'ok' }
    } catch (err) {
      return { ok: false, reason: String(err) }
    }
  },
  removeCustom: (id) => invoke<KeyStatus>('custom_provider_remove', { id }),
  unlock: () => invoke<KeyStatus>('auth_unlock'),
  setRequireAuth: (required) => invoke<KeyStatus>('auth_set_required', { required }),
  onChanged: (listener) => {
    void listen(KEYS_CHANGED, () => listener())
  },
  openKeyPage: (providerId) => {
    const url = providerMeta(providerId)?.keyPageUrl
    if (url) void invoke('open_page', { url }).catch(() => undefined)
  },
  // 開けるのは、Rust 側が、アプリに同梱した接続先の定義から作った一覧にあるページだけ
  openUrl: (url) => {
    void invoke('open_page', { url }).catch(() => undefined)
  },
  // 返事の中のリンクと出典。Rust 側が、https の普通の宛先であることを確かめてから開く
  openLink: (url) => {
    void invoke('open_link', { url }).catch(() => undefined)
  },
  // Google の「検索の候補」。Rust 側が、Google の検索の宛先であることを確かめてから開く
  openSuggestion: (url) => {
    void invoke('open_search_suggestion', { url }).catch(() => undefined)
  },
}

// ---- 添付と作業場所（画面の窓から、Rust に直接頼む） ----

export const tauriFiles: FilesApi = {
  workspaces: true,
  pickFiles: (convId) => invoke<PickResult>('attach_pick', { convId }),
  discard: (convId, id) => invoke('attach_discard', { convId, id }),
  pickWorkspace: (convId) => invoke<WorkspaceInfo | null>('workspace_pick', { convId }),
  clearWorkspace: (convId) => invoke('workspace_clear', { convId }),
  workspaceFiles: (convId) => invoke<string[]>('workspace_files', { convId }),
  attachFromWorkspace: (convId, paths) => invoke<PickResult>('workspace_attach', { convId, paths }),
}

// ---- コーディングエージェント ----
// 起動するのは Rust 側だけ。ここから渡すのは「どの作業を、どのエージェントで、どんな指示で」だけで、コマンド行は渡せない。

const AGENTS_CHANGED = 'agents:changed'
const BROWSER_CHANGED = 'browser:changed'
/** Rust 側が、出力の最後に流す合図（コマンドの戻り値は、出力の行より先に届くことがあるので、終わりはこの合図で知る） */
const AGENT_END = '\u001emaic-end'
/** 合図が届かなかったときに、待つのをやめるまでの時間（ミリ秒） */
const AGENT_END_WAIT_MS = 3000

// ---- 外のサービス（MCP）。つなぐのは Rust 側。鍵・トークンは、Rust が OS の安全な保存場所に置く ----

const MCP_CHANGED = 'mcp:changed'

/** エンジンの窓が使う窓口：サーバーの様子を読む・道具を呼ぶ（道具を呼べるのは、エンジンの窓だけ） */
export const tauriMcp: McpPlatform = {
  servers: () => invoke<McpServerView[]>('mcp_list'),
  onChanged: (listener) => {
    void listen(MCP_CHANGED, () => listener())
  },
  call: (id, tool, args) => invoke<{ content: string; isError: boolean }>('mcp_call', { id, tool, arguments: args }),
}

/** 画面の窓が使う窓口：サーバーを足す・外す・オンオフ・道具ごとの許可・ログイン */
/** 書き出し：保存先を選ぶ画面を出して、保存する。保存した場所を返す（やめたら、null） */
export const saveExport = (name: string, data: Uint8Array): Promise<string | null> => invoke<string | null>('export_save', { name, data: Array.from(data) })

/** 記憶のメモのフォルダを、OS のファイルの画面で開く */
export const openMemoryFolder = (): void => void invoke('memory_open_folder').catch(() => undefined)
/** 0.6.1（D）：画面が使えるようになった（起動の速さを、この PC に控える） */
export const startupReady = (): void => void invoke('startup_ready').catch(() => undefined)

export const tauriMcpAdmin: McpAdminApi = {
  list: () => invoke<McpServerView[]>('mcp_list'),
  add: (server) => invoke<McpServerView[]>('mcp_add', { server }),
  remove: (id) => invoke<McpServerView[]>('mcp_remove', { id }),
  setEnabled: (id, enabled) => invoke<McpServerView[]>('mcp_set_enabled', { id, enabled }),
  setTool: (id, tool, enabled) => invoke<McpServerView[]>('mcp_set_tool', { id, tool, enabled }),
  setReadOnly: (id, on) => invoke<McpServerView[]>('mcp_set_read_only', { id, on }),
  connect: (id) => invoke<McpServerView[]>('mcp_connect', { id }),
  login: (id) => invoke<McpServerView[]>('mcp_login', { id }),
  logout: (id) => invoke<McpServerView[]>('mcp_logout', { id }),
  pickFolder: () => invoke<string | null>('mcp_pick_folder'),
}

/** エンジンの窓が使う、エージェントの窓口 */
export const tauriAgents: AgentPlatform = {
  registered: () => invoke<(AgentInfo & { keyBilled?: boolean })[]>('agent_list').then((list) => list.map(({ kind, version, isolated, keyBilled }) => ({ kind, version, isolated, keyBilled: keyBilled === true }))),
  onChanged: (listener) => {
    void listen(AGENTS_CHANGED, () => listener())
  },
  run: (convId, job, onLine) =>
    new Promise<AgentRunResult>((resolve, reject) => {
      let result: AgentRunResult | undefined
      let ended = false
      const finish = (): void => {
        if (result && ended) resolve(result)
      }
      const channel = new Channel<string>()
      channel.onmessage = (line) => {
        if (line === AGENT_END) {
          ended = true
          finish()
        } else {
          onLine(line)
        }
      }
      invoke<AgentRunResult>('agent_run', { convId, request: job, onLine: channel }).then((r) => {
        result = r
        finish()
        setTimeout(() => {
          ended = true
          finish()
        }, AGENT_END_WAIT_MS)
      }, reject)
    }),
  stop: (runId) => {
    void invoke('agent_stop', { runId }).catch(() => undefined)
  },
  integrate: (convId, runId, taskIds) => invoke<IntegrateOutcome>('agent_integrate', { convId, runId, taskIds }),
  revertIntegration: (convId, runId, before, after) => invoke<RevertOutcome>('agent_revert_integration', { convId, runId, before, after }),
  pr: {
    prepare: (convId, runId, taskIds) => invoke<PrPrepared>('agent_pr_prepare', { convId, runId, taskIds }),
    push: (convId, runId) => invoke<void>('agent_pr_push', { convId, runId }),
    repo: (convId) => invoke<{ owner: string; repo: string } | null>('agent_repo', { convId }),
  },
  cleanup: (convId, runId, deleteBranches) => invoke('agent_cleanup', { convId, runId, deleteBranches }),
  cleanupTask: (convId, runId, taskId, deleteBranch) => invoke('agent_cleanup_task', { convId, runId, taskId, deleteBranch }),
  view: (runId, taskId, what) => invoke<string>('agent_view', { runId, taskId, what }),
  readImage: (runId, taskId, path, seat) => invoke<{ base64: string; mime: string }>('agent_read_image', { runId, taskId, path, seat: seat === true }),
  seatFiles: (convId, runId, taskId, files, prepared) => invoke('seat_files', { convId, runId, taskId, files, prepared }),
  approveSecrets: (convId, runId, taskId) => invoke<string[]>('agent_secrets_approve', { convId, runId, taskId }),
  retest: (convId, runId, taskId) => invoke<AgentCommandResult | null>('agent_retest', { convId, runId, taskId }),
  reread: (convId, runId, taskId) => invoke<RereadOutcome>('agent_reread', { convId, runId, taskId }),
  stopTask: (runId, taskId) => invoke<boolean>('agent_stop_task', { runId, taskId }),
  rewind: (convId, runIds, at) => invoke<RewindItem[]>('agent_rewind', { convId, runIds, at }),
  unrewind: (convId, items) => invoke<RewindItem[]>('agent_rewind_undo', { convId, items }),
  rewindTask: (convId, runId, taskId, seq) => invoke<RewindItem>('agent_rewind_task', { convId, runId, taskId, seq }),
  inject: (runId, taskId, text) => invoke<void>('agent_inject', { runId, taskId, text }),
  integration: {
    build: (convId, runId, taskIds, files) => invoke<IntegrationBuild>('agent_integration_build', { convId, runId, taskIds, files }),
    check: (convId, runId) => invoke<IntegrationCheck>('agent_integration_check', { convId, runId }),
    prepareFix: (convId, runId, fixId, taskId) => invoke<string[]>('agent_integration_prepare_fix', { convId, runId, fixId, taskId }),
    mergeFix: (convId, runId, fixId) => invoke<string[]>('agent_integration_merge_fix', { convId, runId, fixId }),
    writeNote: (convId, runId, text) => invoke<void>('agent_integration_note', { convId, runId, text }),
  },
}

/** 画面の窓が使う、エージェントの登録と「エージェントの決まり」 */
/** 0.6.8（B）：報告用の情報に入れる、OS の名前と版（利用者の名前・場所は入らない） */
export const tauriReportOs = (): Promise<string> => invoke<string>('report_os')

/** 0.6.17：作業場所の中のターミナル（PC の画面からだけ。AI には出力を見せない） */
export const tauriTerminal: TerminalApi = {
  open: (convId, runId, taskId) => invoke<TermView>('terminal_open', { convId, runId: runId ?? null, taskId: taskId ?? null }),
  list: (convId) => invoke<TermView[]>('terminal_list', { convId }),
  read: (id, from) => invoke<TermOutput>('terminal_read', { id, from }),
  write: (id, data) => invoke<void>('terminal_write', { id, data }),
  resize: (id, cols, rows) => invoke<void>('terminal_resize', { id, cols, rows }),
  interrupt: (id) => invoke<TermView>('terminal_interrupt', { id }),
  close: (id) => invoke<void>('terminal_close', { id }),
  paste: (id, selected) => invoke<string>('terminal_paste', { id, selected: selected ?? null }),
  shell: () => invoke<{ shell: string; shells: string[]; loadProfile?: boolean }>('terminal_shell_get'),
  setShell: (shell) => invoke<void>('terminal_shell_set', { shell }),
  setLoadProfile: (load) => invoke<void>('terminal_profile_set', { load }),
  onChanged: (listener) => {
    let stop: (() => void) | undefined
    let stopped = false
    void listen<{ convId?: string; focus?: string }>('terminals-changed', (e) => listener(e.payload ?? {})).then((un) => {
      if (stopped) un()
      else stop = un
    })
    return () => {
      stopped = true
      stop?.()
    }
  },
}

export const tauriAgentAdmin: AgentAdminApi = {
  terminal: tauriTerminal,
  discover: () => invoke<{ candidates: AgentInfo[]; registered: AgentInfo[] }>('agent_discover'),
  register: (kind, program) => invoke<AgentInfo[]>('agent_register', { kind, program }),
  unregister: (kind) => invoke<AgentInfo[]>('agent_unregister', { kind }),
  commands: (convId) => invoke<WorkspaceCommands>('workspace_commands_get', { convId }),
  setCommands: (convId, commands) => invoke<WorkspaceCommands>('workspace_commands_set', { convId, commands }),
  wslStatus: () => invoke<WslStatus[]>('wsl_status'),
  tools: () => invoke<ToolsView>('tools_get'),
  setNodePath: (path) => invoke<ToolsView>('tools_set_node', { path }),
  setGoogleAppKey: (enabled) => invoke<ToolsView>('tools_set_google_key', { enabled }),
  setAgyApiKey: (enabled) => invoke<ToolsView>('tools_set_agy_api_key', { enabled }),
  setLargeLimit: (mb) => invoke<ToolsView>('tools_set_large_limit', { mb }),
  ignoreLarge: (convId, paths) => invoke<string[]>('agent_ignore_large', { convId, paths }),
  browser: {
    status: () => invoke<BrowserView>('browser_status'),
    setEnabled: (enabled) => invoke<BrowserView>('browser_set_enabled', { enabled }),
    open: (url) => invoke<BrowserView>('browser_open', { url }),
    tab: (tab, action) => invoke<BrowserView>('browser_tab', { tab, action }),
    forget: (clearData) => invoke<BrowserView>('browser_forget', { clearData }),
    send: (id, allow, site) => invoke<BrowserView>('browser_send', { id, allow, site }),
    sendBackground: (tab, quiet) => invoke<BrowserView>('browser_send_background', { tab, quiet }),
    pick: (tab, action) => invoke<PickView>('browser_pick', { tab, action }),
    tile: (tab) => invoke<void>('browser_tile', { tab }),
    onChanged: (listener) => {
      void listen(BROWSER_CHANGED, () => listener())
    },
  },
  data: {
    size: () => invoke<DataSizeView>('data_size'),
    oldRecords: (days) => invoke<OldRecordsView>('data_old_records', { days }),
    deleteOldRecords: (days) => invoke<OldRecordsView>('data_delete_old_records', { days }),
    previous: {
      status: () => invoke<PreviousDataView>('migration_status'),
      seen: () => invoke<PreviousDataView>('migration_seen'),
      size: () => invoke<number>('migration_previous_size'),
      remove: () => invoke<PreviousDataView>('migration_delete_previous'),
    },
  },
  setAgentAppKey: (kind, enabled) => invoke<ToolsView>('tools_set_agent_app_key', { kind, enabled }),
  // 0.6.40：ほかの AI から操作する MCP
  control: {
    status: () => invoke<ControlView>('control_status'),
    set: (enabled, port) => invoke<ControlView>('control_set', { enabled, port }),
    connectInfo: () => invoke<{ url: string; token: string }>('control_connect_info'),
    resetToken: () => invoke<ControlView>('control_reset_token'),
  },
  cliStatus: () => invoke<CliStatus[]>('cli_status'),
  cliLogin: (kind) => invoke<void>('cli_login', { kind }),
  cliInstall: (kind) => invoke<void>('cli_install', { kind }),
  cliInstallLines: () => invoke<{ kind: string; command: string }[]>('cli_install_lines'),
  playFolder: (runId, taskId) => invoke<void>('play_folder', { runId, taskId }),
  openIn: (runId, taskId, app) => invoke<void>('open_worktree_in', { runId, taskId, app }),
  shared: (convId) => invoke<SharedView>('workspace_shared_get', { convId }),
  approveShared: (convId, hash) => invoke<SharedView>('workspace_shared_approve', { convId, hash }),
  saveShared: (convId, config) => invoke<SharedView>('workspace_shared_save', { convId, config }),
  setSecret: (convId, name, value) => invoke<WorkspaceCommands>('workspace_secret_set', { convId, name, value }),
  deleteSecret: (convId, name) => invoke<WorkspaceCommands>('workspace_secret_delete', { convId, name }),
  envNames: () => invoke<EnvView>('env_names'),
  setEnvPolicy: (block, allow) => invoke<EnvView>('env_policy_set', { block, allow }),
}

/** エンジンの窓が使う、契約で動く席の窓口（ログインしてある CLI を、読むだけで動かす。起動は Rust 側だけ） */
export const tauriCliSeats: CliSeatHost = {
  chat: (request) => invoke<CliChatOutcome>('cli_chat', { request }),
  stop: (requestId) => invoke<void>('cli_stop', { requestId }),
  status: () => invoke<CliStatus[]>('cli_status'),
}

/** 生成の道具：宛先とキーは Rust 側が決める。止めるときは、中継と同じ口で止める */
export const tauriGen: GenPlatform = {
  async run(request, signal) {
    const requestId = request.requestId
    const stop = (): void => {
      void invoke('relay_cancel', { requestId })
    }
    signal?.addEventListener('abort', stop, { once: true })
    try {
      return await invoke<GenRunResult>('gen_run', { request })
    } finally {
      signal?.removeEventListener('abort', stop)
    }
  },
  thumbnail,
  modelViews,
  videoFrames,
}

/** 作ったものを開く：動かすのも、窓を開くのも、Rust 側（この PC の中の住所だけ） */
export const tauriPlay: PlayPlatform = {
  start: (convId, runId, taskKey, open) => invoke<PlayView>('play_start', { convId, runId, taskId: taskKey, open }),
  open: (id, how) => invoke<void>('play_open', { id, how }),
  stop: (id) => invoke<void>('play_stop', { id }),
  status: (id) => invoke<PlayView | null>('play_status', { id }),
  // 0.6.15：言葉で開く（作業場所そのもの・フォルダ・VS Code・中継の道具への答え）。0.6.16：中身の見立て・1つのファイルを既定のアプリで
  workspace: {
    start: (convId, baseRun, open) => invoke<PlayView>('play_start_workspace', { convId, baseRun: baseRun ?? null, open }),
    approve: (convId, baseRun) => invoke<string[]>('workspace_secrets_approve', { convId, baseRun }),
    openIn: (convId, runId, taskKey, how) => invoke<string>('chat_open_in', { convId, runId: runId ?? null, taskId: taskKey ?? null, how }),
    answer: (reqId, content, isError) => invoke<void>('open_tool_answer', { reqId, content, isError }),
    probe: (convId, runId, taskKey) => invoke<OpenProbe>('chat_open_probe', { convId, runId: runId ?? null, taskId: taskKey ?? null }),
    openFile: (convId, runId, taskKey, path) => invoke<string>('chat_open_file', { convId, runId: runId ?? null, taskId: taskKey ?? null, path }),
    terminal: (convId, runId, taskKey) => invoke<TermView>('terminal_open', { convId, runId: runId ?? null, taskId: taskKey ?? null }).then((v) => v.dir),
    terminals: (convId) => invoke<TermView[]>('terminal_list', { convId }).then((list) => list.filter((v) => v.running).length),
    // 0.6.35：人が、作業者の会話を、アプリの中のターミナルで引き継ぐ（PC のアプリだけ。スマホ・サーバーには、この口は無い）
    handover: (convId, runId, taskKey, kind, session) => invoke<TermView>('terminal_handover', { convId, runId, taskId: taskKey, kind, session: session ?? null }).then(() => undefined),
  },
  check: {
    start: (convId, runId, taskKey) => invoke<{ id: string; url: string; browser: string }>('check_start', { convId, runId, taskId: taskKey }),
    stop: (id) => invoke<void>('check_stop', { id }),
    shot: (runId, ref) => invoke<{ mime: string; base64: string }>('check_shot', { runId, shot: ref }),
    // 0.5.6：API キーの席の、ブラウザの道具（合言葉は Rust の中だけ。渡すのは、呼び出しの ID と、道具の名前と引数）
    tools: {
      open: (id, requestId, label) => invoke('check_open', { id, requestId, label }),
      call: (requestId, name, input) => invoke('check_call', { requestId, name, arguments: input }),
      close: (requestId) => invoke('check_close', { requestId }),
      // 0.6.9（C）：API キーのチャットの席の、ふだんの作業の内蔵ブラウザ
      seatOpen: (runId, taskId, requestId, external, sites) => invoke('seat_browser_open', { runId, taskId, requestId, external, sites }),
    },
  },
}

// ---- コアの側（エンジンを動かす、隠れた窓） ----

export const tauriCorePlatform: CorePlatform = {
  provider: (id) => createProvider(id, relayFetch),
  storage,
  async keyReadiness() {
    const status = await invoke<KeyStatus>('key_status')
    return {
      locked: status.locked,
      ready: Object.fromEntries(Object.entries(status.providers).map(([id, p]) => [id, p.configured])),
      custom: readCustomProviders(status.custom),
    }
  },
  onKeysChanged: (listener) => {
    void listen(KEYS_CHANGED, () => listener())
  },
  // 添付の中身と、作業場所は、Rust 側から読む（決めるのは、画面の窓のダイアログだけ）
  attachments: { load: (convId, id) => invoke<string>('attach_load', { convId, id }) },
  workspace: (convId) => invoke<WorkspaceInfo | null>('workspace_get', { convId }),
  workspaceFiles: (convId) => invoke<string[]>('workspace_files', { convId }),
  workspaceExcerpts: (convId) => invoke<FileExcerpt[]>('workspace_excerpts', { convId }),
  ownMcp: (convId) => invoke<OwnMcp>('own_mcp', { convId }),
  agents: tauriAgents,
  play: tauriPlay,
  cliSeats: tauriCliSeats,
  // 実行中は PC を眠らせない（頼むのは Rust 側。OS の公式の方法で、画面は消える）
  power: {
    hold: (id) => invoke<void>('power_hold', { id }),
    release: (id) => invoke<void>('power_release', { id }),
  },
  mcp: tauriMcp,
  // 0.6.40：ほかの AI から操作する MCP の道具への答え（受け口は Rust 側）
  control: { answer: (reqId, content, isError) => invoke<void>('control_answer', { reqId, content, isError }) },
  // 画像の生成：通信は、中継（キーは、Rust 側が付ける）。作った画像は、その会話の添付の置き場所に保存する
  images: {
    generate: createImageClient(relayFetch).generate,
    store: (convId, name, data) => invoke<AttachmentRef>('image_store', { convId, name, data }),
    thumbnail,
  },
  // 生成の道具（音楽・3D・動画と、画像の一部の会社）。宛先とキーは Rust 側
  gen: tauriGen,
  // 記憶のメモ（PC の中の Markdown）。読み書きするのは、エンジンの窓だけ
  memory: {
    list: () => invoke<string[]>('memory_list'),
    load: (name) => invoke<string>('memory_load', { name }),
    save: (name, text) => invoke('memory_save', { name, text }),
    remove: (name) => invoke('memory_delete', { name }),
  },
  // 0.5.4 から、同梱の版だけ（外からは取りにいかない。署名もしない）
  catalog: { bundled: BUNDLED_CATALOG },
}

const CORE_COMMAND = 'core:command'
const CORE_EVENT = 'core:event'

/** コアが出したイベントを、Rust 経由ですべての画面に配る */
export const publishToClients = (event: CoreEvent): void => {
  void invoke('core_publish', { event })
}

/** 画面からのコマンドを、Rust 経由で受け取ってコアに渡す */
export async function serveCore(core: Core): Promise<void> {
  // この窓あてに送られるイベントなので、窓の受け口で聞く
  await getCurrentWebviewWindow().listen<CoreCommand>(CORE_COMMAND, (e) => core.handle(e.payload))
  // 受け取る準備ができたことを Rust に知らせる（それまでに届いたコマンドは、Rust がためておいて流す）
  await invoke('core_ready')
}

// ---- 画面の側 ----

/** エンジンのイベントを聞いている相手。Rust からの知らせは1回だけ聞き始めて、ここに配る（つなぎ先を替えて戻るたびに、聞く口を増やさないため） */
const coreListeners: ((event: CoreEvent) => void)[] = []
let coreListening = false

export const tauriTransport: Transport = {
  send: (command) => {
    void invoke('core_dispatch', { command })
  },
  onEvent: (listener) => {
    coreListeners.push(listener)
    if (coreListening) return
    coreListening = true
    void listen<CoreEvent>(CORE_EVENT, (e) => {
      for (const l of coreListeners) l(e.payload)
    })
  },
}

/** ライセンス（この PC のプラン）。番号は、Rust 側だけが持つ。ここに戻ってくるのは、プランの状態と、番号の末尾4文字だけ */
export const tauriLicense: LicenseApi = {
  status: () => invoke<LicenseStatus>('license_status'),
  activate: (key) => invoke<LicenseStatus>('license_activate', { key }),
  trial: (email) => invoke<LicenseStatus>('license_trial', { email }),
  refresh: () => invoke<LicenseStatus>('license_refresh'),
  checkout: (plan, seats, email) => invoke<LicenseStatus>('license_checkout', { plan, seats, email: email ?? null }),
  claim: () => invoke<LicenseStatus>('license_claim'),
  cancelCheckout: () => invoke<LicenseStatus>('license_cancel_checkout'),
  portal: () => invoke<void>('license_portal'),
  deactivate: () => invoke<LicenseStatus>('license_deactivate'),
  plans: () => invoke<PlanList>('license_plans'),
}
