import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { ConnectionsApi, HostApi, LinkStatus, PairedDevice, Profile, SshApi } from '../app/connections'
import type { RemoteMessage } from './remote'

// つなぎ先の操作を、Rust 側に頼む（デスクトップアプリと、スマホのアプリで、同じ）。
// 暗号化・鍵・つなぎ直しは、Rust 側が受け持つ。ここを通るのは、つなぎ先の控え（公開してよいもの）と、通り道の中のメッセージだけ。

const REMOTE_MESSAGE = 'remote:message'
const REMOTE_STATUS = 'remote:status'

const messageListeners: ((message: RemoteMessage) => void)[] = []
const statusListeners: ((status: LinkStatus) => void)[] = []
let listening = false

/** Rust からの知らせを、1回だけ聞き始める */
function ensureListening(): void {
  if (listening) return
  listening = true
  void listen<RemoteMessage>(REMOTE_MESSAGE, (e) => {
    for (const l of messageListeners) l(e.payload)
  })
  void listen<LinkStatus>(REMOTE_STATUS, (e) => {
    for (const l of statusListeners) l(e.payload)
  })
}

/** この PC のエンジンに、スマホをつなぐための操作（デスクトップアプリだけ） */
export const tauriHost: HostApi = {
  status: () => invoke<{ relay: boolean; devices: PairedDevice[]; connected: string[]; pairing: boolean }>('host_status'),
  openPairing: () => invoke<{ code: string; svg: string; minutes: number }>('host_pairing_open'),
  closePairing: () => invoke('host_pairing_close'),
  revoke: (id) => invoke<boolean>('host_device_revoke', { id }),
}

/** 0.6.43：SSH で別の PC のサーバー版につなぐ（デスクトップアプリだけ。動かすのは、Rust が組み立てた1行だけ） */
export const tauriSsh: SshApi = {
  line: (plan) => invoke<string>('ssh_line', { plan }),
  open: (plan) => invoke('ssh_open', { plan }),
}

export function tauriConnections(options: { host?: HostApi; scan?: () => Promise<string>; deviceName?: string; ssh?: SshApi } = {}): ConnectionsApi {
  return {
    profiles: () => invoke<Profile[]>('remote_profiles'),
    pair: (code, name) => invoke<Profile>('remote_pair', { code, name }),
    forget: (id) => invoke<Profile[]>('remote_forget', { id }),
    open: (id) => invoke('remote_open', { id }),
    close: () => invoke('remote_close'),
    send: (message) => {
      void invoke('remote_send', { message }).catch(() => undefined)
    },
    onMessage: (listener) => {
      ensureListening()
      messageListeners.push(listener)
    },
    onStatus: (listener) => {
      ensureListening()
      statusListeners.push(listener)
    },
    ...options,
  }
}
