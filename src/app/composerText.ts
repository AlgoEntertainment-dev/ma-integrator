import { useSyncExternalStore } from 'react'

// 0.6.2（B）：入力欄に書きかけの依頼（会話ごと。この画面の中だけ）。
// 「効果を測る」を、入力欄の横から「…」のメニューに移したので、メニューからも、書きかけの依頼を読めるようにする

const texts = new Map<string, string>()
const listeners = new Set<() => void>()

export const composerText = (convId: string): string => texts.get(convId) ?? ''

export function setComposerText(convId: string, text: string): void {
  if (text) texts.set(convId, text)
  else texts.delete(convId)
  for (const l of listeners) l()
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function useComposerText(convId: string): [string, (text: string) => void] {
  const text = useSyncExternalStore(subscribe, () => composerText(convId))
  return [text, (next) => setComposerText(convId, next)]
}
