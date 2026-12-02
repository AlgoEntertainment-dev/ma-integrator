import { STREAM_CUT } from '../engine'

// 各社への通信の共通部分。
// ここで組み立てる要求には、認証ヘッダー（APIキー）を一切入れない。
// キーは Rust 側の中継が、接続先ごとの決まったヘッダーで付ける（画面側はキーを持たない）。

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 各社向けに組み立てた要求。中継（Rust）にそのまま渡す */
export interface HttpRequestSpec {
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: unknown
}

/** 提供元が返したエラー */
export class ProviderError extends Error {
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.name = 'ProviderError'
    this.status = status
  }
}

/** 各社のエラー応答（{"error": {"message": "..."}} など）から説明文を取り出す。 */
export function extractErrorMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const err = (body as { error?: unknown }).error
  if (typeof err === 'string') return err
  if (err && typeof err === 'object') {
    const msg = (err as { message?: unknown }).message
    if (typeof msg === 'string') return msg
  }
  const msg = (body as { message?: unknown }).message
  return typeof msg === 'string' ? msg : undefined
}

/**
 * 各社がエラーの種類を表すのに使う印を取り出す
 * （OpenAI の error.code、Anthropic の error.type、Google の error.status など）。
 * 画面で「原因」と「次にすること」を決めるのに使う。
 */
export function extractErrorTag(body: unknown): string | undefined {
  const err = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
  if (!err || typeof err !== 'object') return undefined
  for (const key of ['code', 'type', 'status'] as const) {
    const value = (err as Record<string, unknown>)[key]
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

/**
 * 2xx 以外なら、応答の本文から説明を取り出して ProviderError を投げる。
 * 文面は `HTTP 状態コード [種類の印]: 説明` の形にそろえる。
 */
export async function ensureOk(res: Response): Promise<Response> {
  if (res.ok) return res
  let detail: string | undefined
  let tag: string | undefined
  try {
    const body: unknown = JSON.parse(await res.text())
    detail = extractErrorMessage(body)
    tag = extractErrorTag(body)
  } catch {
    // 本文が JSON でなければ、状態コードだけを伝える
  }
  throw new ProviderError(`HTTP ${res.status}${tag ? ` [${tag}]` : ''}${detail ? `: ${detail}` : ''}`, res.status)
}

/** 組み立てた要求を送る。 */
export function send(fetchImpl: FetchLike, spec: HttpRequestSpec, signal?: AbortSignal): Promise<Response> {
  return fetchImpl(spec.url, {
    method: spec.method,
    headers: spec.headers,
    body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
    signal,
  })
}

export async function sendForJson(fetchImpl: FetchLike, spec: HttpRequestSpec, signal?: AbortSignal): Promise<unknown> {
  return (await ensureOk(await send(fetchImpl, spec, signal))).json()
}

export const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** 出典の一覧を整える：https の宛先だけを残し、同じ宛先は1つにまとめる（多すぎるときは、先頭の20件） */
export function tidySources(found: { url?: unknown; title?: unknown }[]): { url: string; title?: string }[] | undefined {
  const seen = new Map<string, { url: string; title?: string }>()
  for (const s of found) {
    if (typeof s.url !== 'string' || !/^https:\/\//i.test(s.url) || seen.has(s.url)) continue
    seen.set(s.url, { url: s.url, ...(typeof s.title === 'string' && s.title.trim() ? { title: s.title.trim().slice(0, 200) } : {}) })
  }
  return seen.size > 0 ? [...seen.values()].slice(0, 20) : undefined
}

/**
 * 本文で引用した場所（start_index〜end_index。文字の数で数える）の直後に、出典の押せるリンク「[番号](URL)」を差し込む。
 * 番号は、出典の一覧（tidySources の順）と同じ。引用した場所が、もうその URL へのリンクなら、足さない。
 * 場所が分からない出典は、差し込まない（答えの下の一覧には出る）。差し込むものが無ければ undefined
 */
export function inlineCitations(text: string, cited: { url?: unknown; start_index?: unknown; end_index?: unknown }[]): string | undefined {
  const order = (tidySources(cited) ?? []).map((s) => s.url)
  const chars = Array.from(text)
  const marks = new Map<number, string[]>()
  for (const c of cited) {
    if (typeof c.url !== 'string' || typeof c.end_index !== 'number' || !Number.isInteger(c.end_index)) continue
    const n = order.indexOf(c.url) + 1
    if (n === 0 || c.end_index < 0 || c.end_index > chars.length) continue
    const start = typeof c.start_index === 'number' && c.start_index >= 0 && c.start_index <= c.end_index ? c.start_index : c.end_index
    const span = chars.slice(start, c.end_index).join('')
    // もう、その出典へのリンクになっている
    if (span.includes(c.url) || span.includes(c.url.replace(/[?#].*$/, ''))) continue
    const link = `[${n}](${c.url})`
    const at = marks.get(c.end_index) ?? []
    if (!at.includes(link)) at.push(link)
    marks.set(c.end_index, at)
  }
  if (marks.size === 0) return undefined
  for (const at of [...marks.keys()].sort((a, b) => b - a)) chars.splice(at, 0, ` ${marks.get(at)!.join(' ')}`)
  return chars.join('')
}

/** data: の形の URL（画像や PDF を、要求の中に直接入れるときの書き方） */
export const dataUrl = (mime: string, base64: string): string => `data:${mime};base64,${base64}`

/** system のメッセージを1つの文字列にまとめる（会話の外に出す接続先で使う） */
export const joinSystem = (messages: { role: string; content: string }[]): string =>
  messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n')

/** 途中で切れた応答の、原因を調べるための記録。会話の中身は、入れない（数と、イベントの種類の名前だけ） */
export interface StreamDiag {
  /** 届いたイベントの数 */
  events: number
  /** 最後に届いたイベントの種類（提供元が種類を付けているときだけ） */
  last?: string
  /** 提供元が言っていた、応答の状態や、終わりの理由（届いていれば） */
  state?: string
  /** 届いた本文の文字数 */
  chars: number
  /** 提供元が数えた、出力のトークン数（届いていれば） */
  outputTokens?: number
}

/**
 * ストリーミングの応答が、終わりの合図（提供元ごとに決まっている、最後のイベント）なしで切れたときのエラー。
 * 通信が途中で切れたときに起きる。これを成功として扱うと、空の返事や、途中までの返事が、そのまま「完了」になる。
 * 「network:」で始めてあるので、返事が1文字も届いていなければ、エンジンが、間を空けて、1回だけやり直す。
 * うしろに、原因を調べるための記録を付ける（例：[events=1 last=response.created state=in_progress text=0]）
 */
export const streamCutError = (d: StreamDiag): ProviderError =>
  new ProviderError(
    `${STREAM_CUT} [events=${d.events} last=${d.last ?? '-'}${d.state ? ` state=${d.state}` : ''} text=${d.chars}${d.outputTokens !== undefined ? ` out=${d.outputTokens}` : ''}]`,
  )
