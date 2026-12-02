import type { Provider } from '../engine'
import { createProvider, OPENAI_COMPATIBLE, providerMeta } from '../providers'
import type { FetchLike } from '../providers/http'
import { warningsFromBody, warningsFromHeaders } from './probe'

// 自動の見張りから各社を呼ぶときの、通信の出口。
// アプリでは Rust 側の中継がキーを付けるが、見張りは GitHub Actions の中で動くので、ここでキーを付ける。
// 決まりは中継と同じ：キーを付けるのは、その接続先の決まったドメインあての要求だけ。リダイレクトは追わない。

/** キーの渡し方（Rust 側の中継 src-tauri/src/relay.rs と同じ） */
type Auth = { header: string; prefix: string }
const BEARER: Auth = { header: 'authorization', prefix: 'Bearer ' }
const BUILTIN_AUTH: Record<string, Auth> = {
  openrouter: BEARER,
  openai: BEARER,
  anthropic: { header: 'x-api-key', prefix: '' },
  google: { header: 'x-goog-api-key', prefix: '' },
}

export function authOf(providerId: string): Auth | undefined {
  if (BUILTIN_AUTH[providerId]) return BUILTIN_AUTH[providerId]
  const def = OPENAI_COMPATIBLE.find((d) => d.id === providerId)
  if (!def) return undefined
  return def.auth === 'bearer' ? BEARER : { header: def.auth.header.toLowerCase(), prefix: '' }
}

/** 接続先ごとの、キーを入れる環境変数の名前（GitHub の秘密情報の名前と同じ） */
export const keyEnvName = (providerId: string): string => (providerId === 'google' ? 'GEMINI_API_KEY' : `${providerId.toUpperCase().replace(/-/g, '_')}_API_KEY`)

/** 環境変数から、接続先ごとのキーを読む（入っているものだけ） */
export function keysFromEnv(env: Record<string, string | undefined>, providerIds: string[]): Record<string, string> {
  const keys: Record<string, string> = {}
  for (const id of providerIds) {
    const value = (env[keyEnvName(id)] ?? (id === 'google' ? env.GOOGLE_API_KEY : undefined))?.trim()
    if (value) keys[id] = value
  }
  return keys
}

/** キーを伏せ字にする（エラーの文面や記録に、キーが混ざらないように） */
export const redact = (text: string, secrets: string[]): string => secrets.filter((s) => s.length >= 8).reduce((out, secret) => out.split(secret).join('***'), text)

export interface KeyedFetchOptions {
  base?: FetchLike
  /** 応答に含まれていた、非推奨の警告を受け取る */
  onWarnings?: (warnings: string[]) => void
}

/**
 * キーを付けて送る通信の出口。
 * - 宛先が、その接続先のドメイン（https）でなければ送らない
 * - 画面側の決まりと同じく、呼び出し側が認証のヘッダーを付けてきたら断る
 * - 応答は、いったん全部読んでから返す（非推奨の警告を、ヘッダーと本文から拾うため）
 */
export function keyedFetch(providerId: string, key: string | undefined, options: KeyedFetchOptions = {}): FetchLike {
  const base = options.base ?? fetch
  const host = providerMeta(providerId)?.host
  const auth = authOf(providerId)
  return async (input, init) => {
    const url = new URL(input)
    if (!host || !auth || url.protocol !== 'https:' || url.host !== host) throw new Error(`endpoint_not_allowed: ${providerId}`)
    const headers = new Headers(init?.headers)
    for (const name of ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key', 'cookie']) {
      if (headers.has(name)) throw new Error(`header_not_allowed: ${name}`)
    }
    if (key) headers.set(auth.header, `${auth.prefix}${key}`)
    let res: Response
    try {
      res = await base(input, { ...init, headers, redirect: 'error' })
    } catch (err) {
      throw new Error(`network: ${redact(err instanceof Error ? err.message : String(err), key ? [key] : [])}`)
    }
    const text = redact(await res.text(), key ? [key] : [])
    // 警告を拾うのは、モデルの呼び出し（POST）だけ。モデル一覧の説明文には「deprecated」という言葉が普通に出てくるため
    if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
      const warnings = [...warningsFromHeaders(res.headers.entries()), ...warningsFromBody(text)]
      if (warnings.length > 0) options.onWarnings?.(warnings)
    }
    return new Response(text, { status: res.status, headers: res.headers })
  }
}

export interface Access {
  provider: Provider
  /** 直前までの呼び出しで拾った警告を取り出して、空にする */
  takeWarnings(): string[]
}

/** その接続先の実体（アプリと同じ実装）を、キーつきの通信の出口で作る */
export function accessTo(providerId: string, key: string | undefined, base?: FetchLike): Access | undefined {
  let warnings: string[] = []
  const provider = createProvider(providerId, () =>
    keyedFetch(providerId, key, {
      base,
      onWarnings: (found) => {
        warnings.push(...found)
      },
    }),
  )
  if (!provider) return undefined
  return {
    provider,
    takeWarnings: () => {
      const out = warnings
      warnings = []
      return out
    },
  }
}
