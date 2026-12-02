import { useEffect, useImperativeHandle, useRef, type Ref } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { chunkInput, isLightColor, lastLines, LIGHT_ANSI, nextPollDelay, terminalKey } from '../app/terminalPanel'
import type { TerminalApi } from '../app/platform'

// 0.6.18：ターミナルの画面（xterm.js）。疑似端末の出力を、そのまま描く（色・カーソルの移動・vim などの画面）。
// 打った文字（Enter・Ctrl+C・矢印なども）は、そのまま Rust の疑似端末に送る。AI には何も渡さない。
// 重い部品なので、ターミナルの欄を開いたときだけ読み込む（Terminal.tsx から lazy で）。

export interface TerminalViewHandle {
  /** 会話に貼るもの：選んだ部分（無ければ、画面に出ている最後の 50 行）と、選んでいたか */
  pasteSource(): { text: string; selected: boolean }
  focus(): void
}

const isMac = (): boolean => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const isWindows = (): boolean => /Win/.test(navigator.platform || navigator.userAgent)

/** いまの色（明るい・暗い）を、画面の色の決まりから読む。明るい背景では、読める 16 色にする */
function themeOf(el: HTMLElement): Record<string, string> {
  const css = getComputedStyle(el)
  const v = (name: string, fallback: string): string => css.getPropertyValue(name).trim() || fallback
  const background = v('--surface-2', '#eef0f4')
  const base = { background, foreground: v('--text', '#1c2026'), cursor: v('--accent', '#2f6fed'), selectionBackground: 'rgba(91, 141, 255, 0.35)' }
  return isLightColor(background) ? { ...base, ...LIGHT_ANSI } : base
}

export default function TerminalView({ api, id, onRunning, onError, ref }: { api: TerminalApi; id: string; onRunning: (running: boolean) => void; onError: (err: unknown) => void; ref?: Ref<TerminalViewHandle> }) {
  const boxRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const cb = useRef({ onRunning, onError })
  cb.current = { onRunning, onError }

  useImperativeHandle(ref, () => ({
    pasteSource: () => {
      const term = termRef.current
      if (!term) return { text: '', selected: false }
      const selected = term.getSelection()
      if (selected.trim()) return { text: selected, selected: true }
      const buf = term.buffer.active
      const lines: string[] = []
      for (let i = Math.max(0, buf.length - 400); i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? '')
      return { text: lastLines(lines, 50), selected: false }
    },
    focus: () => termRef.current?.focus(),
  }))

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const mac = isMac()
    const term = new Terminal({
      fontFamily: 'ui-monospace, SFMono-Regular, Consolas, "Cascadia Mono", monospace',
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      theme: themeOf(box),
      macOptionIsMeta: true,
      ...(isWindows() ? { windowsPty: { backend: 'conpty' as const } } : {}),
    })
    termRef.current = term
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(box)
    let stopped = false
    // 開き直したときは、覚えている出力を始めから描き直す。そのあいだに、古い問い（カーソルの位置など）に答えて、シェルへ送らないようにする
    let replaying = true
    let next = 0
    let delay = 16
    let timer: ReturnType<typeof setTimeout> | undefined
    let running: boolean | undefined
    // 入力は、届いた順に送る（長い貼り付けは分ける）
    let sending: Promise<void> = Promise.resolve()
    const send = (data: string): void => {
      if (replaying || stopped) return
      for (const part of chunkInput(data)) sending = sending.then(() => api.write(id, part)).catch((err: unknown) => cb.current.onError(err))
      // 打ったら、すぐ読む
      delay = 16
      if (timer) {
        clearTimeout(timer)
        timer = setTimeout(() => void tick(), 16)
      }
    }
    const tick = async (): Promise<void> => {
      timer = undefined
      let got = false
      try {
        const out = await api.read(id, next)
        if (stopped) return
        next = out.next
        if (out.text) {
          got = true
          const first = replaying
          term.write(out.text, () => {
            if (first) replaying = false
          })
        } else if (replaying) {
          replaying = false
        }
        if (out.running !== running) {
          running = out.running
          cb.current.onRunning(out.running)
        }
      } catch (err) {
        if (stopped) return
        cb.current.onError(err)
        return
      }
      delay = nextPollDelay(delay, got)
      if (!stopped) timer = setTimeout(() => void tick(), delay)
    }
    const onData = term.onData(send)
    const onBinary = term.onBinary(send)
    const onResize = term.onResize(({ cols, rows }) => void api.resize(id, cols, rows).catch(() => undefined))
    term.attachCustomKeyEventHandler((e) => {
      const what = terminalKey(e, term.hasSelection(), mac)
      if (what === 'copy') {
        const text = term.getSelection()
        if (text) void navigator.clipboard?.writeText(text).catch(() => undefined)
        term.clearSelection()
        e.preventDefault()
        return false
      }
      // 貼り付けは、ブラウザに任せる（xterm.js が貼り付けを受け取って、送る）
      if (what === 'paste') return false
      return true
    })
    const refit = (): void => {
      if (stopped || box.clientWidth === 0 || box.clientHeight === 0) return
      try {
        fit.fit()
      } catch {
        // 見えていないときは、合わせない
      }
    }
    refit()
    void api.resize(id, term.cols, term.rows).catch(() => undefined)
    const observer = new ResizeObserver(() => refit())
    observer.observe(box)
    // 明るい・暗いが変わったら、色を合わせる
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    const recolor = (): void => {
      term.options.theme = themeOf(box)
    }
    media?.addEventListener?.('change', recolor)
    void tick()
    term.focus()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      observer.disconnect()
      media?.removeEventListener?.('change', recolor)
      onData.dispose()
      onBinary.dispose()
      onResize.dispose()
      term.dispose()
      termRef.current = null
    }
  }, [api, id])

  return <div ref={boxRef} className="terminal-screen" onClick={() => termRef.current?.focus()} />
}
