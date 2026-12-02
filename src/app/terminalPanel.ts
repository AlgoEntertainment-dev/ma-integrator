import { useSyncExternalStore } from 'react'

// 0.6.17：ターミナルの欄を、どの会話で出しているか（この画面の中だけ）。
// 欄を閉じても、ターミナルは動いたまま（止めるのは「閉じる」・作業用のコピーを消したとき・アプリを閉じたとき）。

export interface TerminalPanelState {
  convId: string
  /** いま前に出すターミナル */
  focus?: string
  /** 開き直すたびに増える（同じものを、もう一度前に出すため） */
  seq: number
}

let state: TerminalPanelState | null = null
let seq = 0
const listeners = new Set<() => void>()

const notify = (): void => {
  for (const l of listeners) l()
}

export function openTerminalPanel(convId: string, focus?: string): void {
  state = { convId, focus, seq: ++seq }
  notify()
}

export function closeTerminalPanel(): void {
  state = null
  notify()
}

export const terminalPanel = (): TerminalPanelState | null => state

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export const useTerminalPanel = (): TerminalPanelState | null => useSyncExternalStore(subscribe, terminalPanel)

/** 0.6.18：1回に送る入力の長さ（Rust の上限 64KB より小さく。長い貼り付けは分けて、順に送る） */
export const INPUT_CHUNK = 16_000

/** 入力を、送れる長さに分ける（サロゲートペアの途中では切らない） */
export function chunkInput(data: string, max = INPUT_CHUNK): string[] {
  const out: string[] = []
  let at = 0
  while (at < data.length) {
    let end = Math.min(data.length, at + max)
    const code = data.charCodeAt(end - 1)
    if (end < data.length && code >= 0xd800 && code <= 0xdbff) end--
    out.push(data.slice(at, end))
    at = end
  }
  return out
}

/** 出力を読む間隔：届いたらすぐ次を読み、届かなければ少しずつ間を空ける（最大 250ms） */
export function nextPollDelay(prev: number, got: boolean): number {
  if (got) return 16
  return Math.min(250, Math.max(32, Math.round(prev * 1.6)))
}

/**
 * 0.6.18：キーの扱い（Windows・Linux）。選んでいるときの Ctrl+C と、Ctrl+Shift+C はコピー、Ctrl+V と Ctrl+Shift+V は貼り付け（ブラウザに任せる）。
 * ほかは、そのままシェルへ（選んでいないときの Ctrl+C は、動いているものを止める）。Mac は、Cmd+C・Cmd+V がふつうに使えるので、何もしない
 */
export function terminalKey(e: { type: string; key: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }, hasSelection: boolean, mac: boolean): 'copy' | 'paste' | 'pass' {
  if (mac || e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return 'pass'
  const key = e.key.toLowerCase()
  if (key === 'c' && (e.shiftKey || hasSelection)) return 'copy'
  if (key === 'v') return 'paste'
  return 'pass'
}

/** 色が明るいか（#rgb・#rrggbb・rgb()）。読めなければ、明るいとみる */
export function isLightColor(css: string): boolean {
  const c = css.trim()
  let rgb: number[] | undefined
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c)
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].replace(/./g, (x) => x + x) : hex[1]
    rgb = [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16))
  } else {
    const m = /^rgba?\(([^)]+)\)$/i.exec(c)
    if (m) rgb = m[1].split(/[ ,/]+/).slice(0, 3).map((x) => Number.parseFloat(x))
  }
  if (!rgb || rgb.some((x) => !Number.isFinite(x))) return true
  // 人の目の感じ方に近い明るさ
  return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] > 140
}

/**
 * 0.6.18：明るい背景のときの 16 色（xterm.js の既定の色は暗い背景むけで、黄・水色・白が読めない）。
 * 暗い背景のときは、xterm.js の既定のまま
 */
export const LIGHT_ANSI = {
  black: '#1c2026',
  red: '#c4262e',
  green: '#1f7a1f',
  yellow: '#8a6400',
  blue: '#2f5fd0',
  magenta: '#a03ca8',
  cyan: '#0b7285',
  white: '#5c6370',
  brightBlack: '#6b7280',
  brightRed: '#d9363e',
  brightGreen: '#2b8a3e',
  brightYellow: '#9c6f00',
  brightBlue: '#3b6fe0',
  brightMagenta: '#b246bd',
  brightCyan: '#0c8599',
  brightWhite: '#374151',
} as const

/** 「会話に貼る」で選んでいないとき：画面に出ている最後の n 行（後ろの空の行は外す） */
export function lastLines(lines: string[], n = 50): string {
  const kept = lines.map((l) => l.replace(/\s+$/, ''))
  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop()
  return kept.slice(-n).join('\n')
}

/** 会話に貼る形：入力欄の文の後ろに、コードの囲みで足す */
export function pasteBlock(current: string, text: string): string {
  const fence = text.includes('```') ? '````' : '```'
  const block = `${fence}\n${text.replace(/\s+$/, '')}\n${fence}\n`
  return current.trim() ? `${current.replace(/\s+$/, '')}\n\n${block}` : block
}
