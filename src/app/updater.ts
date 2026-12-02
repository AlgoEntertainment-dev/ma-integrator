// アプリ本体の更新の確認と適用。
// 起動時と、起動中も定期的に確認し、新しい版があれば、更新内容を見せて、ワンクリックで適用できるようにする。
// 実際の確認・ダウンロード・再起動は、環境ごとの UpdaterApi が受け持つ（デスクトップアプリでは Tauri の更新の仕組み）。

export interface UpdateInfo {
  version: string
  /** 更新内容（リリースノート） */
  notes: string
  date?: string
}

export interface UpdaterApi {
  /** 更新の配布元が設定されているか。まだなら、確認しにいかない */
  configured(): Promise<boolean>
  /** いま動いている版 */
  currentVersion(): Promise<string>
  /** 新しい版があれば、その情報を返す。無ければ null */
  check(): Promise<UpdateInfo | null>
  /** ダウンロードして入れ替え、アプリを起動し直す。進み具合（0〜1。大きさが分からなければ null）を知らせる */
  install(onProgress: (fraction: number | null) => void): Promise<void>
  /**
   * 定期の確認を環境の側が受け持つとき（デスクトップアプリでは Rust 側。画面を閉じているあいだも確認する）の、
   * 「新しい版を見つけた」の受け口。これがあれば、ここ（画面の側）では定期の確認をしない
   */
  onFound?(listener: (info: UpdateInfo) => void): void
}

/** 更新の状態。ここに無い遷移は起こさない（watcher の中の1か所だけで変える） */
export type UpdateState =
  | { status: 'idle' }
  /** 更新の配布元が、まだ設定されていない（配布の準備ができていないビルド）。確認しない */
  | { status: 'unconfigured' }
  | { status: 'checking' }
  | { status: 'none'; checkedAt: number }
  | { status: 'available'; info: UpdateInfo }
  | { status: 'installing'; info: UpdateInfo; progress: number | null }
  /** 確認か適用に失敗した。次の定期確認で、また試す */
  | { status: 'error'; message: string; info?: UpdateInfo }

/** 起動中に更新を確認する間隔 */
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface UpdateWatcher {
  /** 起動時の確認をして、そのあとは定期的に確認する */
  start(): void
  checkNow(): Promise<void>
  /** 見つかっている更新を適用する */
  install(): Promise<void>
  getState(): UpdateState
  stop(): void
}

export function createUpdateWatcher(
  api: UpdaterApi,
  onChange: (state: UpdateState) => void,
  options: { intervalMs?: number; now?: () => number } = {},
): UpdateWatcher {
  const intervalMs = options.intervalMs ?? UPDATE_CHECK_INTERVAL_MS
  const now = options.now ?? (() => Date.now())
  let state: UpdateState = { status: 'idle' }
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false

  const set = (next: UpdateState): void => {
    state = next
    onChange(state)
  }

  async function checkNow(): Promise<void> {
    // 確認中・適用中は、重ねて確認しない。見つかった更新は、適用するまで出したままにする
    if (state.status === 'checking' || state.status === 'installing' || state.status === 'unconfigured') return
    const found = state.status === 'available' ? state.info : undefined
    if (!found) set({ status: 'checking' })
    try {
      const info = await api.check()
      if (info) set({ status: 'available', info })
      else set({ status: 'none', checkedAt: now() })
    } catch (err) {
      // 確認に失敗しても、すでに見つけてある更新は消さない
      if (found) set({ status: 'available', info: found })
      else set({ status: 'error', message: err instanceof Error ? err.message : String(err) })
    }
  }

  async function install(): Promise<void> {
    if (state.status !== 'available' && !(state.status === 'error' && state.info)) return
    const info = state.info!
    set({ status: 'installing', info, progress: 0 })
    try {
      await api.install((progress) => {
        if (state.status === 'installing') set({ status: 'installing', info, progress })
      })
    } catch (err) {
      set({ status: 'error', message: err instanceof Error ? err.message : String(err), info })
    }
  }

  return {
    start() {
      stopped = false
      const begin = (): void => {
        if (stopped) return
        void checkNow()
        clearInterval(timer)
        if (api.onFound) {
          // 定期の確認は環境の側がする。見つけた知らせを受けたら、お知らせを出す（適用の途中なら、そのまま）
          api.onFound((info) => {
            if (!stopped && state.status !== 'installing') set({ status: 'available', info })
          })
          return
        }
        timer = setInterval(() => void checkNow(), intervalMs)
        ;(timer as { unref?: () => void }).unref?.()
      }
      // 配布元が設定されているかを確かめられなかったときは、設定されているものとして確認しにいく
      api.configured().then(
        (ok) => (ok ? begin() : stopped || set({ status: 'unconfigured' })),
        () => begin(),
      )
    },
    checkNow,
    install,
    getState: () => state,
    stop() {
      stopped = true
      clearInterval(timer)
    },
  }
}
