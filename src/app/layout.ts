import { useSyncExternalStore } from 'react'

// 0.6.24：画面を横に並べる（この画面の中だけ。この PC のブラウザの保存場所に控える。消えても困らない）。
// オンのとき、会話の右に「横の欄」を出し、ターミナル・文書と表・差分とログを、そこに並べる（重ねて出さない）。

const KEY = 'maic.splitView'

const read = (): boolean => {
  try {
    return globalThis.localStorage?.getItem(KEY) === '1'
  } catch {
    return false
  }
}

let split = read()
const listeners = new Set<() => void>()

export function setSplitView(on: boolean): void {
  split = on
  try {
    if (on) globalThis.localStorage?.setItem(KEY, '1')
    else globalThis.localStorage?.removeItem(KEY)
  } catch {
    // 控えられなくても、この画面の中では並べる
  }
  for (const l of listeners) l()
}

export const splitView = (): boolean => split

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export const useSplitView = (): boolean => useSyncExternalStore(subscribe, splitView)

/** 横の欄の、差分とログを入れる場所の id（差分の画面が、ここに出す） */
export const SIDE_SLOT_ID = 'side-slot'
