import type { Core } from '../app/core'
import type { CatalogSource, FilesApi, KeyApi, KeyStatus, PickResult, StorageAdapter, Transport } from '../app/platform'
import type { MemoryStore } from '../app/memory'
import type { AttachmentRef } from '../engine'
import { BUNDLED_CATALOG, type Catalog } from '../catalog'
import type { CoreEvent } from '../app/protocol'
import type { Conversation, Settings } from '../app/types'

// 通信も保存も外に出ない、その場かぎりの代用品。
// テストと、ブラウザでの開発（npm run dev。モックの接続先だけが使える）で使う。

/** 保存先の代用品（メモリの中だけ） */
export function memoryStorage(initial: { conversations?: Conversation[]; settings?: unknown } = {}): StorageAdapter & {
  conversations: Map<string, Conversation>
  settings: Settings | undefined
  saves: number
  blobs: Map<string, unknown>
} {
  const store = {
    conversations: new Map<string, Conversation>((initial.conversations ?? []).map((c) => [c.id, c])),
    settings: undefined as Settings | undefined,
    saves: 0,
    blobs: new Map<string, unknown>(),
    async load() {
      return { conversations: [...store.conversations.values()], settings: store.settings ?? initial.settings }
    },
    async saveConversation(conversation: Conversation) {
      store.saves++
      // 保存した時点の内容を、そのまま取っておく
      store.conversations.set(conversation.id, JSON.parse(JSON.stringify(conversation)) as Conversation)
    },
    async deleteConversation(id: string) {
      store.conversations.delete(id)
    },
    async saveSettings(settings: Settings) {
      store.settings = settings
    },
    async loadBlob(name: string) {
      return store.blobs.get(name) ?? null
    },
    async saveBlob(name: string, value: unknown) {
      store.blobs.set(name, JSON.parse(JSON.stringify(value)))
    },
  }
  return store
}

/** 記憶のメモの置き場所の代用品（メモリの中だけ） */
export function memoryNotes(initial: Record<string, string> = {}): MemoryStore & { notes: Map<string, string> } {
  const notes = new Map<string, string>(Object.entries(initial))
  return {
    notes,
    list: async () => [...notes.keys()].sort(),
    load: async (key) => notes.get(key) ?? '',
    save: async (key, markdown) => void notes.set(key, markdown),
    remove: async (key) => void notes.delete(key),
  }
}

/**
 * 同じ場所で動くコアにつなぐ経路。
 * イベントは、いったん JSON にしてから渡す（プロセスをまたぐ本番と同じく、JSON にできる値だけが通ることを保つ）。
 */
export function inProcessLink(): {
  transport: Transport
  /** コアを作るときに渡す、イベントの出口 */
  emit: (event: CoreEvent) => void
  attach(core: Core): void
} {
  let core: Core | undefined
  const listeners: ((event: CoreEvent) => void)[] = []
  return {
    emit: (event) => {
      const copy = JSON.parse(JSON.stringify(event)) as CoreEvent
      for (const l of listeners) l(copy)
    },
    attach: (c) => {
      core = c
    },
    transport: {
      send: (command) => core?.handle(JSON.parse(JSON.stringify(command))),
      onEvent: (listener) => {
        listeners.push(listener)
      },
    },
  }
}

/** 同梱の版だけを使う、設定ファイルの出どころ */
export function bundledOnlyCatalog(bundled: Catalog = BUNDLED_CATALOG, adapt?: (c: Catalog) => Catalog): CatalogSource {
  return { bundled, adapt }
}

/** 添付の置き場所の代用品（メモリの中だけ） */
export function memoryAttachments(): { load(convId: string, id: string): Promise<string>; save(convId: string, ref: Omit<AttachmentRef, 'id'>, data: string): AttachmentRef } {
  const store = new Map<string, string>()
  let next = 1
  return {
    async load(convId, id) {
      const data = store.get(`${convId}/${id}`)
      if (data === undefined) throw new Error('attachment_not_found')
      return data
    },
    save(convId, ref, data) {
      const id = `mem-${next++}`
      store.set(`${convId}/${id}`, data)
      return { ...ref, id }
    },
  }
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/**
 * ブラウザでの開発時の、添付の選び方：ブラウザのファイル選択を使い、中身はメモリに置く。
 * 作業場所は、デスクトップアプリでしか選べない。
 */
export function browserFiles(attachments: ReturnType<typeof memoryAttachments>): FilesApi {
  const none: PickResult = { attached: [], skipped: [] }
  return {
    workspaces: false,
    pickFiles: (convId) =>
      new Promise<PickResult>((resolve) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.multiple = true
        input.onchange = async () => {
          const result: PickResult = { attached: [], skipped: [] }
          for (const file of [...(input.files ?? [])].slice(0, 10)) {
            const kind = IMAGE_TYPES.includes(file.type) ? 'image' : file.type === 'application/pdf' ? 'pdf' : 'text'
            try {
              let data: string
              if (kind === 'text') {
                data = await file.text()
                if (data.includes('\u0000') || file.size > 200 * 1024) throw new Error(file.size > 200 * 1024 ? 'attachment_too_large' : 'attachment_unsupported_type')
              } else {
                const bytes = new Uint8Array(await file.arrayBuffer())
                let binary = ''
                for (const b of bytes) binary += String.fromCharCode(b)
                data = btoa(binary)
              }
              result.attached.push(attachments.save(convId, { name: file.name, kind, mime: kind === 'text' ? 'text/plain' : file.type, size: file.size }, data))
            } catch (err) {
              result.skipped.push({ name: file.name, reason: err instanceof Error ? err.message : String(err) })
            }
          }
          resolve(result)
        }
        input.oncancel = () => resolve(none)
        input.click()
      }),
    discard: async () => undefined,
    pickWorkspace: async () => null,
    clearWorkspace: async () => undefined,
    workspaceFiles: async () => [],
    attachFromWorkspace: async () => none,
  }
}

const NOT_AVAILABLE: KeyStatus = { available: false, locked: false, authSupported: false, requireAuth: false, providers: {} }

/** キーを登録できない環境（ブラウザでの開発時）の代用品 */
export const noKeyApi: KeyApi = {
  status: async () => NOT_AVAILABLE,
  set: async () => ({ ok: false, reason: 'desktop_only' }),
  remove: async () => NOT_AVAILABLE,
  unlock: async () => NOT_AVAILABLE,
  setRequireAuth: async () => NOT_AVAILABLE,
  onChanged: () => undefined,
  openKeyPage: () => undefined,
  // ブラウザでの開発時は、ふつうのリンクとして新しいタブで開く
  openUrl: (url) => void window.open(url, '_blank', 'noopener'),
  openLink: (url) => void window.open(url, '_blank', 'noopener'),
  openSuggestion: (url) => void window.open(url, '_blank', 'noopener'),
}
