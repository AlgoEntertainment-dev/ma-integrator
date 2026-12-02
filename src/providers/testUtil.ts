import type { ChatRequest } from '../engine'
import type { FetchLike, HttpRequestSpec } from './http'

export interface Seen {
  url: string
  method: string
  headers: Headers
  body: unknown
}

export const sse = (lines: string[]): Response =>
  new Response(lines.join('\n') + '\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** 要求を記録し、URL に応じた応答を返す偽の通信の出口（中継の代わり） */
export function fakeFetch(route: (url: string) => Response): { seen: Seen[]; impl: FetchLike } {
  const seen: Seen[] = []
  const impl: FetchLike = async (url, init) => {
    const raw = init?.body as string | undefined
    seen.push({ url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: raw ? JSON.parse(raw) : undefined })
    return route(url)
  }
  return { seen, impl }
}

/** 役割の指示（system）と、ユーザー・自分・ユーザーの順の会話 */
export const messages: ChatRequest['messages'] = [
  { role: 'system', content: 'あなたは席Aです。' },
  { role: 'user', content: '[ユーザー]\nこんにちは' },
  { role: 'assistant', content: 'どうも' },
  { role: 'user', content: '[ユーザー]\n続けて' },
]

export const schema = {
  name: 'task_review',
  schema: {
    type: 'object',
    properties: { pass: { type: 'boolean' }, reason: { type: 'string' } },
    required: ['pass', 'reason'],
    additionalProperties: false,
  },
}

/** 画面側が付けてはいけない、認証のヘッダー（キーは Rust 側の中継だけが付ける） */
export const AUTH_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key', 'proxy-authorization', 'cookie']

export const authHeadersIn = (spec: HttpRequestSpec): string[] =>
  Object.keys(spec.headers)
    .map((h) => h.toLowerCase())
    .filter((h) => AUTH_HEADERS.includes(h))
