import { getVersion } from '@tauri-apps/api/app'
import { Channel, invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { UpdateInfo, UpdaterApi } from '../app/updater'

// デスクトップアプリの更新。Tauri の更新の仕組み（tauri-plugin-updater）を、Rust 側で使う。
// - 確認・ダウンロード・署名の検証・入れ替え・起動し直しは、Rust 側（src-tauri/src/update.rs）が行う
// - 定期の確認も Rust 側が行う（画面を閉じてトレイに残っているあいだも確認し、見つけたら OS の通知を出す）
// - 画面の窓は、起動したときの確認と、「更新して再起動」を頼むだけ
// 更新の配布元と、署名を検証する公開鍵は、src-tauri/tauri.conf.json の plugins.updater に書いてある。

type InstallEvent = { event: 'progress'; data: { downloaded: number; total: number | null } } | { event: 'downloaded' }

/** Rust 側が、定期の確認で新しい版を見つけたときに送るイベント */
const UPDATE_AVAILABLE = 'update:available'

export const tauriUpdater: UpdaterApi = {
  configured: () => invoke<boolean>('update_configured'),
  currentVersion: () => getVersion(),
  check: () => invoke<UpdateInfo | null>('update_check'),
  async install(onProgress) {
    const channel = new Channel<InstallEvent>()
    channel.onmessage = (message) => {
      if (message.event === 'progress') {
        const { downloaded, total } = message.data
        onProgress(total ? Math.min(1, downloaded / total) : null)
      } else {
        onProgress(1)
      }
    }
    // 失敗したら「分類: 元の文面」の文字列で断られる（画面で、原因と次にすることに直す）
    await invoke('update_install', { onEvent: channel })
  },
  onFound: (listener) => {
    void listen<UpdateInfo>(UPDATE_AVAILABLE, (e) => listener(e.payload))
  },
}
