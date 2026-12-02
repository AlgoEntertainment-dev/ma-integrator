import type { AgentAdminApi, AgentInfo, FilesApi, KeyApi, KeyStatus, PickResult, Transport, WorkspaceCommands, WorkspaceInfo } from '../app/platform'
import type { CoreCommand, CoreEvent } from '../app/protocol'

// 別の場所で動くエンジン（自分のサーバー、または、スマホから見た PC）に、つないだときの橋渡し。
// やり取りは、暗号化された通り道の中のメッセージ（crates/link の session.rs と同じ形）。
// - コマンドは `cmd`、頼みごとは `req`（返事は `res`）、エンジンのイベントは `evt` で届く
// - API キーは、この経路を通らない。キーの登録・削除は、エンジンのある側でだけ行う（ここでは、状態を見るだけ）

/** 暗号化された通り道（Rust 側が持つ）への出入り口 */
export interface RemoteLink {
  send(message: unknown): void
  onMessage(listener: (message: RemoteMessage) => void): void
}

export type RemoteMessage =
  | { t: 'welcome'; engine: EngineInfo; caps?: Capabilities; member?: MemberInfo | null; deviceId?: string }
  | { t: 'evt'; events: CoreEvent[] }
  | { t: 'res'; id: number; ok: true; value: unknown }
  | { t: 'res'; id: number; ok: false; error: string }
  | { t: 'refused'; reason: string; command: string }
  | { t: 'denied'; reason: string }
  | { t: 'resync' }
  | { t: 'pong' }

export interface EngineInfo {
  name: string
  version?: string
  /** server＝サーバー版／desktop＝PC のアプリ */
  kind?: 'server' | 'desktop'
  protocol?: number
}

/** チームで動かすエンジンでの、この端末の持ち主 */
export interface MemberInfo {
  id: string
  name: string
  role: string
}

/** つないだ先で、この画面から、できること */
export interface Capabilities {
  /** server＝キーは、サーバーの設定で登録する／host＝PC の画面で登録する */
  keys?: string
  agents?: string
  /** list＝サーバーの設定にある作業場所から、名前で選ぶ／fixed＝この画面からは、選べない */
  workspaces?: string
  attach?: string
  devices?: boolean
  team?: boolean
}

export interface Remote {
  transport: Transport
  keyApi: KeyApi
  files: FilesApi
  agents: AgentAdminApi
  /** エンジンに、頼みごとをする */
  request<T>(op: string, args?: unknown): Promise<T>
  /** つないだ先の情報（つながるたびに届く） */
  onWelcome(listener: (welcome: Extract<RemoteMessage, { t: 'welcome' }>) => void): void
  /** 通してもらえなかったコマンド（権限が無い、など） */
  onRefused(listener: (reason: string, command: string) => void): void
}

const REQUEST_TIMEOUT_MS = 120_000
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

/** ファイルの中身を、base64 にする */
function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/** この画面で、ファイルを選んでもらう（ブラウザのファイル選択） */
function chooseFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.accept = ['text/*', 'application/pdf', ...IMAGE_TYPES].join(',')
    input.onchange = () => resolve([...(input.files ?? [])].slice(0, 10))
    input.oncancel = () => resolve([])
    input.click()
  })
}

/**
 * 橋渡しを作る。`local` は、この端末の側でする操作（リンクを、この端末のブラウザで開く）。
 * `pickLocalFiles` は、テストで、ファイル選択を差し替えるためのもの
 */
export function createRemote(
  link: RemoteLink,
  local: Pick<KeyApi, 'openKeyPage' | 'openUrl' | 'openLink' | 'openSuggestion'>,
  pickLocalFiles: () => Promise<{ name: string; bytes: Uint8Array }[]> = async () => Promise.all((await chooseFiles()).map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))),
): Remote {
  let nextId = 1
  const pending = new Map<number, { resolve(value: unknown): void; reject(err: Error): void; timer: ReturnType<typeof setTimeout> }>()
  const eventListeners: ((event: CoreEvent) => void)[] = []
  const welcomeListeners: ((welcome: Extract<RemoteMessage, { t: 'welcome' }>) => void)[] = []
  const refusedListeners: ((reason: string, command: string) => void)[] = []
  const keyListeners: (() => void)[] = []
  let caps: Capabilities = {}

  const sendCommand = (command: CoreCommand): void => link.send({ t: 'cmd', command })

  link.onMessage((message) => {
    switch (message.t) {
      case 'welcome':
        caps = message.caps ?? {}
        for (const l of welcomeListeners) l(message)
        // つながった（つなぎ直した）ら、状態の全体を取り直す
        sendCommand({ type: 'hello' })
        for (const l of keyListeners) l()
        return
      case 'evt':
        for (const event of message.events) for (const l of eventListeners) l(event)
        return
      case 'resync':
        sendCommand({ type: 'hello' })
        return
      case 'res': {
        const call = pending.get(message.id)
        if (!call) return
        pending.delete(message.id)
        clearTimeout(call.timer)
        if (message.ok) call.resolve(message.value)
        else call.reject(new Error(message.error))
        return
      }
      case 'refused':
        for (const l of refusedListeners) l(message.reason, message.command)
        return
      default:
        return
    }
  })

  const request = <T>(op: string, args: unknown = {}): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('timeout'))
      }, REQUEST_TIMEOUT_MS)
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      link.send({ t: 'req', id, op, args })
    })

  const refuse = (): Promise<never> => Promise.reject(new Error('not_allowed'))
  const NONE: KeyStatus = { available: false, locked: false, authSupported: false, requireAuth: false, providers: {} }

  const keyApi: KeyApi = {
    // キーは、エンジンのある側に登録する。ここからは、登録してあるかどうかを見るだけ
    status: () => request<KeyStatus>('key_status').then((status) => ({ ...status, available: false }), () => NONE),
    set: async () => ({ ok: false, reason: 'not_allowed' }),
    remove: refuse,
    unlock: refuse,
    setRequireAuth: refuse,
    onChanged: (listener) => void keyListeners.push(listener),
    // リンクを開くのは、この端末の側（渡されたものの中から、開く操作だけを使う）
    openKeyPage: (providerId) => local.openKeyPage(providerId),
    openUrl: (url) => local.openUrl(url),
    openLink: (url) => local.openLink(url),
    openSuggestion: (url) => local.openSuggestion?.(url),
  }

  const merge = (results: PickResult[]): PickResult => ({ attached: results.flatMap((r) => r.attached), skipped: results.flatMap((r) => r.skipped) })

  const files: FilesApi = {
    get workspaces() {
      return caps.workspaces === 'list'
    },
    // この画面で選んだファイルを、エンジンに送る。大きさ・種類・秘密が入りがちな名前は、エンジンの側で確かめる
    async pickFiles(convId) {
      const chosen = await pickLocalFiles()
      const results: PickResult[] = []
      for (const file of chosen) {
        results.push(await request<PickResult>('attach_put', { convId, name: file.name, data: toBase64(file.bytes) }).catch((err) => ({ attached: [], skipped: [{ name: file.name, reason: String(err instanceof Error ? err.message : err) }] })))
      }
      return merge(results)
    },
    discard: (convId, id) => request('attach_discard', { convId, id }),
    // フォルダを選ぶダイアログは、無い。サーバーの設定にある作業場所から、名前で選ぶ（workspaceChoices・chooseWorkspace）
    pickWorkspace: async () => null,
    clearWorkspace: async (convId) => void (await request('workspace_choose', { convId, name: null })),
    workspaceFiles: (convId) => request<string[]>('workspace_files', { convId }),
    attachFromWorkspace: (convId, paths) => request<PickResult>('workspace_attach', { convId, paths }),
    workspaceChoices: () => request<{ name: string; git: boolean }[]>('workspace_list'),
    chooseWorkspace: (convId, name) => request<{ workspace: WorkspaceInfo | null }>('workspace_choose', { convId, name }).then((r) => r.workspace),
    workspaceName: (convId) => request<{ name?: string | null }>('workspace_get', { convId }).then((r) => r.name ?? null),
  }

  const agents: AgentAdminApi = {
    readOnly: true,
    // エージェントの登録は、エンジンのある側で行う。ここでは、登録してあるものを見るだけ
    discover: async () => ({ candidates: [], registered: await request<AgentInfo[]>('agent_list') }),
    register: refuse,
    unregister: refuse,
    commands: (convId) => request<WorkspaceCommands>('commands_get', { convId }),
    setCommands: refuse,
  }

  return {
    transport: {
      send: sendCommand,
      onEvent: (listener) => void eventListeners.push(listener),
    },
    keyApi,
    files,
    agents,
    request,
    onWelcome: (listener) => void welcomeListeners.push(listener),
    onRefused: (listener) => void refusedListeners.push(listener),
  }
}
