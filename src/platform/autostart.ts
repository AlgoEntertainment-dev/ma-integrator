import { invoke, isTauri } from '@tauri-apps/api/core'

// 0.6.65：PC にサインインしたら、裏で起動する（タスクバーの隅に入り、画面は開かない。決まった時間の実行と作業は続く）。
// 登録・解除は Rust 側（auto-launch。HKCU に引用符つきで書く）。デスクトップのアプリの画面だけで出す（スマホ・ブラウザの画面では、出さない）

export const autostartAvailable = (): boolean => isTauri() && !/android|iphone|ipad/i.test(navigator.userAgent)
export const getAutostart = (): Promise<boolean> => invoke<boolean>('autostart_get')
export const setAutostart = (on: boolean): Promise<boolean> => invoke<boolean>('autostart_set', { on })
