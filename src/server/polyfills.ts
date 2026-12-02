// サーバー版のエンジンは、Rust に組み込んだ小さな JS エンジン（QuickJS）の中で動く。
// そこには、ブラウザや Node にある道具（タイマー、中断の合図、文字コードの変換など）が無いので、エンジンが使うぶんだけを、ここで用意する。
// ファイルや通信に触れる道具は、用意しない（エンジンが外に触れられるのは、Rust の窓口に頼んだときだけ）。

export interface PolyfillHost {
  /** ms ミリ秒たったら fn を呼ぶ。返すのは、取り消すための番号 */
  setTimer(fn: () => void, ms: number): number
  clearTimer(id: number): void
  /** 乱数（16進の文字列で、n バイトぶん）。Rust 側の、暗号用の乱数から作る */
  random(n: number): string
  log(text: string): void
}

type Listener = () => void

/** 中断の合図（AbortSignal の、エンジンが使う部分だけ） */
class Signal {
  aborted = false
  reason: unknown = undefined
  onabort: Listener | null = null
  private listeners: { fn: Listener; once: boolean }[] = []

  addEventListener(type: string, fn: Listener, options?: { once?: boolean } | boolean): void {
    if (type !== 'abort' || typeof fn !== 'function') return
    this.listeners.push({ fn, once: typeof options === 'object' && options?.once === true })
  }

  removeEventListener(type: string, fn: Listener): void {
    if (type === 'abort') this.listeners = this.listeners.filter((l) => l.fn !== fn)
  }

  throwIfAborted(): void {
    if (this.aborted) throw this.reason
  }

  /** 合図を出す（AbortController から呼ぶ） */
  fire(reason: unknown): void {
    if (this.aborted) return
    this.aborted = true
    this.reason = reason
    const current = this.listeners
    this.listeners = current.filter((l) => !l.once)
    this.onabort?.()
    for (const l of current) l.fn()
  }
}

class Controller {
  readonly signal = new Signal()
  abort(reason?: unknown): void {
    this.signal.fire(reason ?? new Exception('The operation was aborted.', 'AbortError'))
  }
}

/** DOMException の、エンジンが使う部分だけ（名前で、中断かどうかを見分ける） */
class Exception extends Error {
  constructor(message = '', name = 'Error') {
    super(message)
    this.name = name
  }
}

/** UTF-8 から文字列へ。断片で届いても、文字の途中で切れないように、続きを待つ */
class Decoder {
  private pending: number[] = []

  decode(input?: Uint8Array, options?: { stream?: boolean }): string {
    const bytes = [...this.pending, ...(input ? Array.from(input) : [])]
    let out = ''
    let i = 0
    while (i < bytes.length) {
      const b = bytes[i]
      const size = b < 0x80 ? 1 : b >= 0xc0 && b < 0xe0 ? 2 : b >= 0xe0 && b < 0xf0 ? 3 : b >= 0xf0 && b < 0xf8 ? 4 : 0
      if (size === 0) {
        // 形の合わないバイトは、置き換えの文字にする
        out += '�'
        i++
        continue
      }
      if (i + size > bytes.length) {
        if (options?.stream) break
        out += '�'
        i = bytes.length
        break
      }
      let code = size === 1 ? b : size === 2 ? b & 0x1f : size === 3 ? b & 0x0f : b & 0x07
      let ok = true
      for (let k = 1; k < size; k++) {
        const next = bytes[i + k]
        if ((next & 0xc0) !== 0x80) {
          ok = false
          break
        }
        code = (code << 6) | (next & 0x3f)
      }
      if (!ok) {
        out += '�'
        i++
        continue
      }
      out += String.fromCodePoint(code)
      i += size
    }
    this.pending = options?.stream ? bytes.slice(i) : []
    return out
  }
}

class Encoder {
  encode(text = ''): Uint8Array {
    const out: number[] = []
    for (const ch of text) {
      const code = ch.codePointAt(0) ?? 0xfffd
      if (code < 0x80) out.push(code)
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
      else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
      else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
    return new Uint8Array(out)
  }
}

/** URL の、エンジンが使う部分だけ（宛先のドメインを取り出す） */
class SimpleUrl {
  readonly href: string
  readonly protocol: string
  readonly host: string
  readonly hostname: string
  readonly port: string
  readonly pathname: string
  readonly search: string
  readonly hash: string
  readonly origin: string

  constructor(input: string) {
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(String(input))
    if (!m) throw new TypeError('Invalid URL')
    const authority = m[2].includes('@') ? m[2].slice(m[2].lastIndexOf('@') + 1) : m[2]
    const portAt = authority.lastIndexOf(':')
    const hasPort = portAt > authority.lastIndexOf(']') && portAt >= 0
    this.protocol = m[1].toLowerCase()
    this.hostname = (hasPort ? authority.slice(0, portAt) : authority).toLowerCase()
    this.port = hasPort ? authority.slice(portAt + 1) : ''
    this.host = this.port ? `${this.hostname}:${this.port}` : this.hostname
    this.pathname = m[3] || '/'
    this.search = m[4] ?? ''
    this.hash = m[5] ?? ''
    this.origin = `${this.protocol}//${this.host}`
    this.href = `${this.origin}${this.pathname}${this.search}${this.hash}`
  }

  toString(): string {
    return this.href
  }
}

/** まだ無い道具だけを、足す（Node でのテストでは、もとからあるものを使う） */
export function installPolyfills(host: PolyfillHost, target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): void {
  const define = (name: string, value: unknown): void => {
    if (target[name] === undefined) target[name] = value
  }
  const intervals = new Map<number, number>()
  let nextInterval = 1
  define('setTimeout', (fn: () => void, ms = 0) => host.setTimer(fn, Math.max(0, Number(ms) || 0)))
  define('clearTimeout', (id: number) => host.clearTimer(id))
  define('setInterval', (fn: () => void, ms = 0) => {
    const id = nextInterval++
    const tick = (): void => {
      if (!intervals.has(id)) return
      intervals.set(id, host.setTimer(tick, Math.max(1, Number(ms) || 0)))
      fn()
    }
    intervals.set(id, host.setTimer(tick, Math.max(1, Number(ms) || 0)))
    return id
  })
  define('clearInterval', (id: number) => {
    const timer = intervals.get(id)
    intervals.delete(id)
    if (timer !== undefined) host.clearTimer(timer)
  })
  define('queueMicrotask', (fn: () => void) => void Promise.resolve().then(fn))
  define('AbortController', Controller)
  define('AbortSignal', Signal)
  define('DOMException', Exception)
  define('TextDecoder', Decoder)
  define('TextEncoder', Encoder)
  define('URL', SimpleUrl)
  define('structuredClone', (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value))))
  const hex = (n: number): string => host.random(n)
  define('crypto', {
    randomUUID(): string {
      const h = hex(16).split('')
      // 版（4）と、種類の印を入れる
      h[12] = '4'
      h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)
      const s = h.join('')
      return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
    },
    getRandomValues<T extends Uint8Array>(array: T): T {
      const text = hex(array.length)
      for (let i = 0; i < array.length; i++) array[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16)
      return array
    },
  })
  const print = (...parts: unknown[]): void => host.log(parts.map((p) => (typeof p === 'string' ? p : p instanceof Error ? `${p.name}: ${p.message}` : JSON.stringify(p))).join(' '))
  define('console', { log: print, info: print, warn: print, error: print, debug: print })
}

export const polyfillParts = { Signal, Controller, Exception, Decoder, Encoder, SimpleUrl }
