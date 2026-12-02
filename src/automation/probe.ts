import { explainError, type ErrorCode } from '../app/errors'
import type { Provider } from '../engine'

// 動作確認：モデルを実際に1回呼んで、アプリが使う呼び出し方（通常の会話・ストリーミング・JSON 出力）が通るかを確かめる。
// 呼び出しには、アプリと同じコード（src/providers の、各社向けのリクエストの組み立てと応答の読み取り）を使う。
// だから、ここで失敗するものは、アプリでも失敗する。

export type CheckResult = 'ok' | 'fail' | 'skip'

/**
 * 動作確認の結果の種類。
 * - ok：すべて通った
 * - broken：要求の形や応答の形が合わない（API の仕様変更や、モデル固有の制約の疑い）。修正の下書きに回す
 * - unavailable：提供元の混雑・障害・時間切れ。続けば、おすすめ構成から外す
 * - key：確認用のキーの問題（無効・残高不足・利用上限・権限）。モデルのせいではない
 * - infra：見張りの側の通信の問題。モデルのせいではない
 */
export type Verdict = 'ok' | 'broken' | 'unavailable' | 'key' | 'infra'

/**
 * 呼び出しの失敗の文面が、「このモデルは提供が終わった」と言っているか（DeepSeek の deepseek-chat・deepseek-reasoner のように、
 * 一覧から消える前に、呼び出しで断られるようになるものを、見つけるため）
 */
export function retiredSignal(error: string | undefined): boolean {
  if (!error) return false
  return /(deprecated|discontinued|retired|decommissioned|sunset|shut ?down|end[- ]of[- ]life|no longer (available|supported|served))/i.test(error)
}

export interface ProbeResult {
  providerId: string
  modelId: string
  checks: { chat: CheckResult; stream: CheckResult; json: CheckResult }
  verdict: Verdict
  /** 失敗したときの、元の文面と分類 */
  error?: string
  errorCode?: ErrorCode
  /** 応答に含まれていた、非推奨の警告（ヘッダーや本文） */
  warnings: string[]
  latencyMs: number
}

export const probeKey = (providerId: string, modelId: string): string => `${providerId}:${modelId}`

const KEY_CODES: ErrorCode[] = ['keys_locked', 'missing_key', 'invalid_key', 'no_credit', 'spend_limit', 'permission', 'rate_limit']
const UNAVAILABLE_CODES: ErrorCode[] = ['overloaded', 'timeout', 'server_error']

/** エラーの分類（アプリのエラーの対応表と同じ分類）から、結果の種類を決める */
export function verdictOf(code: ErrorCode): Verdict {
  if (KEY_CODES.includes(code)) return 'key'
  if (UNAVAILABLE_CODES.includes(code)) return 'unavailable'
  if (code === 'network') return 'infra'
  return 'broken'
}

/** 出力の上限。考える過程にトークンを使うモデルでも、短い答えが出るだけの余裕を持たせる */
export const PROBE_MAX_TOKENS = 1024

const SYSTEM = 'You are a connectivity check for an application. Follow the instruction exactly and keep the answer as short as possible.'

const PROBE_SCHEMA = {
  name: 'probe',
  schema: {
    type: 'object',
    properties: { ok: { type: 'boolean' }, word: { type: 'string' } },
    required: ['ok', 'word'],
    additionalProperties: false,
  },
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export interface ProbeOptions {
  /** JSON スキーマ出力に対応していないと分かっているモデルは、JSON 出力の確認を飛ばす */
  supportsJsonSchema?: boolean
  /** 直前の呼び出しの応答に含まれていた、非推奨の警告を取り出す（通信の出口が集めたもの） */
  takeWarnings?: () => string[]
  now?: () => number
  signal?: AbortSignal
}

/**
 * モデルを呼んで確かめる。呼び出しは多くて2回：
 * 1. 役割の指示つきの短い会話。答えが空でなければ「通常の会話」、断片が1つ以上届けば「ストリーミング」が通った
 * 2. JSON スキーマを指定した呼び出し。その形の JSON が返れば「JSON 出力」が通った
 */
export async function probeModel(provider: Provider, modelId: string, options: ProbeOptions = {}): Promise<ProbeResult> {
  const now = options.now ?? (() => Date.now())
  const started = now()
  const result: ProbeResult = {
    providerId: provider.id,
    modelId,
    checks: { chat: 'skip', stream: 'skip', json: 'skip' },
    verdict: 'ok',
    warnings: [],
    latencyMs: 0,
  }
  const fail = (error: string): ProbeResult => {
    const code = explainError(error, provider.id).code
    return { ...result, verdict: verdictOf(code), error, errorCode: code, warnings: [...new Set(result.warnings)], latencyMs: now() - started }
  }
  const collect = (): void => {
    result.warnings.push(...(options.takeWarnings?.() ?? []))
  }

  // 1. 通常の会話とストリーミング
  let deltas = 0
  try {
    const reply = await provider.streamChat({
      model: modelId,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: 'Reply with exactly this word and nothing else: pong' },
      ],
      maxTokens: PROBE_MAX_TOKENS,
      signal: options.signal,
      onDelta: () => {
        deltas++
      },
    })
    collect()
    if (!reply.text.trim()) {
      result.checks.chat = 'fail'
      return fail(reply.truncated ? 'empty output (cut off at the output limit)' : 'empty output')
    }
    result.checks.chat = 'ok'
    result.checks.stream = deltas > 0 ? 'ok' : 'fail'
    if (deltas === 0) return fail('no streamed fragments (the answer did not arrive as a stream)')
  } catch (err) {
    collect()
    result.checks.chat = 'fail'
    result.checks.stream = 'fail'
    return fail(errorText(err))
  }

  // 2. JSON 出力
  if (options.supportsJsonSchema !== false) {
    try {
      const reply = await provider.streamChat({
        model: modelId,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: 'Return a JSON object with "ok" set to true and "word" set to "pong".' },
        ],
        maxTokens: PROBE_MAX_TOKENS,
        jsonSchema: PROBE_SCHEMA,
        signal: options.signal,
      })
      collect()
      let parsed: unknown
      try {
        parsed = JSON.parse(reply.text)
      } catch {
        result.checks.json = 'fail'
        return fail(`json output is not valid JSON: ${reply.text.slice(0, 200)}`)
      }
      const shaped = !!parsed && typeof parsed === 'object' && typeof (parsed as { ok?: unknown }).ok === 'boolean' && typeof (parsed as { word?: unknown }).word === 'string'
      result.checks.json = shaped ? 'ok' : 'fail'
      if (!shaped) return fail(`json output does not match the schema: ${reply.text.slice(0, 200)}`)
    } catch (err) {
      collect()
      result.checks.json = 'fail'
      return fail(errorText(err))
    }
  }

  return { ...result, warnings: [...new Set(result.warnings)], latencyMs: now() - started }
}

// ---- 応答に含まれる、非推奨の警告 ----

/** 応答のヘッダーから、非推奨の警告らしいものを拾う（Deprecation・Sunset・Warning、名前に deprecat を含むもの） */
export function warningsFromHeaders(headers: Iterable<[string, string]>): string[] {
  const out: string[] = []
  for (const [name, value] of headers) {
    const lower = name.toLowerCase()
    if (lower === 'deprecation' || lower === 'sunset' || lower === 'warning' || lower.includes('deprecat')) out.push(`${lower}: ${value}`.slice(0, 300))
  }
  return out
}

/** 応答の本文から、非推奨の警告らしいもの（"warning"・"warnings"・"deprecation…" という項目）を拾う */
export function warningsFromBody(text: string): string[] {
  const out: string[] = []
  const pattern = /"(warnings?|deprecat[a-z_]*)"\s*:\s*("(?:[^"\\]|\\.){1,300}"|\[[^\]]{1,500}\])/gi
  for (const match of text.matchAll(pattern)) {
    out.push(`${match[1]}: ${match[2]}`.slice(0, 400))
    if (out.length >= 5) break
  }
  return out
}
