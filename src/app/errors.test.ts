import { describe, expect, it } from 'vitest'
import { t } from '../i18n'
import { ensureOk } from '../providers/http'
import { EXTERNAL_PAGES, explainError, parseError, type ErrorCode } from './errors'

/** 提供元が返すエラー応答を、アプリの中での文面（`HTTP 状態 [印]: 文面`）にする */
async function asRaw(status: number, body: unknown): Promise<string> {
  const res = new Response(JSON.stringify(body), { status })
  return ensureOk(res).then(
    () => '',
    (e: Error) => e.message,
  )
}

describe('エラーの文面の分解', () => {
  it('状態コード・印・文面に分ける', () => {
    expect(parseError('HTTP 429 [insufficient_quota]: You exceeded your current quota')).toEqual({
      status: 429,
      tag: 'insufficient_quota',
      message: 'You exceeded your current quota',
    })
    expect(parseError('HTTP 401: No auth credentials found')).toEqual({ status: 401, tag: undefined, message: 'No auth credentials found' })
    expect(parseError('HTTP 503')).toEqual({ status: 503, tag: undefined, message: '' })
    expect(parseError('network: connection refused')).toEqual({ message: 'network: connection refused' })
  })

  it('各社のエラー応答から、種類を表す印を取り出して文面に入れる', async () => {
    expect(await asRaw(429, { error: { message: 'quota', type: 'insufficient_quota', code: 'insufficient_quota' } })).toBe(
      'HTTP 429 [insufficient_quota]: quota',
    )
    expect(await asRaw(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })).toBe(
      'HTTP 529 [overloaded_error]: Overloaded',
    )
    expect(await asRaw(429, { error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } })).toBe(
      'HTTP 429 [RESOURCE_EXHAUSTED]: quota',
    )
    // OpenRouter は、印が数字だけ（状態コードと同じ）なので、付けない
    expect(await asRaw(402, { error: { code: 402, message: 'Insufficient credits' } })).toBe('HTTP 402: Insufficient credits')
  })
})

/** 対応表：提供元 × 返ってくるエラー → 分類と、次の操作 */
const TABLE: { provider: string; status: number; body: unknown; code: ErrorCode; action?: string }[] = [
  // ---- OpenRouter ----
  { provider: 'openrouter', status: 401, body: { error: { code: 401, message: 'No auth credentials found' } }, code: 'invalid_key', action: 'settings' },
  { provider: 'openrouter', status: 402, body: { error: { code: 402, message: 'Insufficient credits. Add more using https://openrouter.ai/credits' } }, code: 'no_credit', action: 'https://openrouter.ai/credits' },
  { provider: 'openrouter', status: 403, body: { error: { code: 403, message: 'Your input was flagged by moderation' } }, code: 'blocked' },
  { provider: 'openrouter', status: 400, body: { error: { code: 400, message: 'x/unknown is not a valid model ID' } }, code: 'model_not_found' },
  { provider: 'openrouter', status: 404, body: { error: { code: 404, message: 'No endpoints found for x/model' } }, code: 'model_not_found' },
  { provider: 'openrouter', status: 408, body: { error: { code: 408, message: 'Your request timed out' } }, code: 'timeout' },
  { provider: 'openrouter', status: 429, body: { error: { code: 429, message: 'You are being rate limited' } }, code: 'rate_limit' },
  { provider: 'openrouter', status: 502, body: { error: { code: 502, message: 'Your chosen model is down' } }, code: 'overloaded' },
  { provider: 'openrouter', status: 503, body: { error: { code: 503, message: 'No available model provider' } }, code: 'overloaded' },
  { provider: 'openrouter', status: 400, body: { error: { code: 400, message: "This endpoint's maximum context length is 128000 tokens" } }, code: 'context_too_long', action: 'new_conversation' },

  // ---- OpenAI ----
  { provider: 'openai', status: 401, body: { error: { message: 'Incorrect API key provided: sk-***', type: 'invalid_request_error', code: 'invalid_api_key' } }, code: 'invalid_key', action: 'settings' },
  { provider: 'openai', status: 429, body: { error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' } }, code: 'no_credit', action: 'https://platform.openai.com/settings/organization/billing' },
  { provider: 'openai', status: 429, body: { error: { message: 'Prepaid credits are depleted', code: 'credit_balance_exhausted' } }, code: 'no_credit', action: 'https://platform.openai.com/settings/organization/billing' },
  { provider: 'openai', status: 429, body: { error: { message: 'Monthly limit reached', code: 'organization_spend_limit_exceeded' } }, code: 'spend_limit', action: 'https://platform.openai.com/settings/organization/limits' },
  { provider: 'openai', status: 429, body: { error: { message: 'Rate limit reached for requests', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }, code: 'rate_limit' },
  { provider: 'openai', status: 403, body: { error: { message: 'Country, region, or territory not supported', code: 'unsupported_country_region_territory' } }, code: 'permission', action: 'https://platform.openai.com/api-keys' },
  { provider: 'openai', status: 404, body: { error: { message: 'The model `gpt-x` does not exist or you do not have access to it.', code: 'model_not_found' } }, code: 'model_not_found' },
  { provider: 'openai', status: 400, body: { error: { message: 'Your input exceeds the context window of this model.', code: 'context_length_exceeded' } }, code: 'context_too_long', action: 'new_conversation' },
  { provider: 'openai', status: 500, body: { error: { message: 'The server had an error', type: 'server_error' } }, code: 'server_error' },
  { provider: 'openai', status: 503, body: { error: { message: 'The engine is currently overloaded', code: 'server_is_overloaded' } }, code: 'overloaded' },

  // ---- Anthropic ----
  { provider: 'anthropic', status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, code: 'invalid_key', action: 'settings' },
  { provider: 'anthropic', status: 402, body: { type: 'error', error: { type: 'billing_error', message: 'There is an issue with your billing' } }, code: 'no_credit', action: 'https://platform.claude.com/settings/billing' },
  { provider: 'anthropic', status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, code: 'no_credit', action: 'https://platform.claude.com/settings/billing' },
  { provider: 'anthropic', status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'This request would exceed your workspace spend limit.' } }, code: 'spend_limit', action: 'https://platform.claude.com/settings/limits' },
  { provider: 'anthropic', status: 403, body: { type: 'error', error: { type: 'permission_error', message: 'Your API key does not have permission to use the specified resource.' } }, code: 'permission', action: 'https://platform.claude.com/settings/keys' },
  { provider: 'anthropic', status: 404, body: { type: 'error', error: { type: 'not_found_error', message: 'model: claude-x' } }, code: 'model_not_found' },
  { provider: 'anthropic', status: 413, body: { type: 'error', error: { type: 'request_too_large', message: 'Request exceeds the maximum allowed number of bytes.' } }, code: 'context_too_long', action: 'new_conversation' },
  { provider: 'anthropic', status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 1200000 tokens > 1000000 maximum' } }, code: 'context_too_long', action: 'new_conversation' },
  { provider: 'anthropic', status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'Number of request tokens has exceeded your rate limit' } }, code: 'rate_limit' },
  { provider: 'anthropic', status: 500, body: { type: 'error', error: { type: 'api_error', message: 'Internal server error' } }, code: 'server_error' },
  { provider: 'anthropic', status: 504, body: { type: 'error', error: { type: 'timeout_error', message: 'The request timed out' } }, code: 'timeout' },
  { provider: 'anthropic', status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, code: 'overloaded' },
  { provider: 'anthropic', status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'messages: at least one message is required' } }, code: 'bad_request' },

  // ---- Google ----
  { provider: 'google', status: 400, body: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }, code: 'invalid_key', action: 'settings' },
  { provider: 'google', status: 403, body: { error: { code: 403, message: 'Your API key was reported as leaked. Please use another API key.', status: 'PERMISSION_DENIED' } }, code: 'permission', action: 'https://aistudio.google.com/apikey' },
  { provider: 'google', status: 404, body: { error: { code: 404, message: 'models/gemini-x is not found for API version v1beta', status: 'NOT_FOUND' } }, code: 'model_not_found' },
  { provider: 'google', status: 429, body: { error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } }, code: 'rate_limit' },
  { provider: 'google', status: 429, body: { error: { code: 429, message: 'Your prepayment credits are depleted. Please go to AI Studio to manage your prepay balance.', status: 'RESOURCE_EXHAUSTED' } }, code: 'no_credit', action: 'https://aistudio.google.com/apikey' },
  { provider: 'google', status: 500, body: { error: { code: 500, message: 'An internal error has occurred.', status: 'INTERNAL' } }, code: 'server_error' },
  { provider: 'google', status: 503, body: { error: { code: 503, message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } }, code: 'overloaded' },
  { provider: 'google', status: 504, body: { error: { code: 504, message: 'Deadline exceeded', status: 'DEADLINE_EXCEEDED' } }, code: 'timeout' },
  { provider: 'google', status: 400, body: { error: { code: 400, message: 'Invalid JSON payload received.', status: 'INVALID_ARGUMENT' } }, code: 'bad_request' },
]

describe('各社のエラーと、表示する内容の対応表', () => {
  it.each(TABLE)('$provider $status → $code', async ({ provider, status, body, code, action }) => {
    const explained = explainError(await asRaw(status, body), provider)
    expect(explained.code).toBe(code)
    const got =
      explained.action?.kind === 'link' ? explained.action.url : explained.action?.kind
    expect(got).toBe(action)
  })

  it('どの分類にも、日本語の「原因」と「次にすること」がある', () => {
    const codes = new Set<ErrorCode>([...TABLE.map((r) => r.code), 'keys_locked', 'missing_key', 'network', 'refusal', 'desktop_only', 'not_allowed', 'unknown'])
    for (const code of codes) {
      const help = t.errorHelp[code]
      expect(help.cause('OpenRouter').length, code).toBeGreaterThan(5)
      expect(help.next.length, code).toBeGreaterThan(5)
      // 日本語で書いてある
      expect(help.cause('OpenRouter') + help.next, code).toMatch(/[ぁ-んァ-ヶ一-龠]/)
    }
  })

  it('残高不足は、その提供元の名前と、残高を足すページを示す', () => {
    const e = explainError('HTTP 402: Insufficient credits', 'openrouter')
    expect(t.errorHelp[e.code].cause(e.provider ?? '')).toBe('OpenRouter のクレジット（残高）が足りません。')
    expect(e.action).toEqual({ kind: 'link', url: 'https://openrouter.ai/credits', target: 'credits' })
    expect(t.errorHelp.actions[e.action!.kind === 'link' ? e.action!.target : 'settings']).toBe('残高を追加するページを開く')
  })

  it('キーが無効なら、設定画面を開くボタンを出す', () => {
    const e = explainError('HTTP 401: No auth credentials found', 'openrouter')
    expect(e.action).toEqual({ kind: 'settings' })
    expect(t.errorHelp.actions.settings).toBe('設定を開く')
  })
})

describe('アプリの中で起きるエラー', () => {
  const cases: [string, ErrorCode, string | undefined][] = [
    ['keys_locked', 'keys_locked', 'settings'],
    ['workspace_no_commits', 'workspace_no_commits', undefined],
    ["agent_usage_limit[claude] five_hour 1795258800: You've hit your session limit", 'agent_usage_limit', undefined],
    ['missing_api_key', 'missing_key', 'settings'],
    ['invalid_key', 'invalid_key', 'settings'],
    ['network: error sending request', 'network', undefined],
    ['Failed to fetch', 'network', undefined],
    ['refusal: お手伝いできません', 'refusal', undefined],
    ['blocked: SAFETY', 'blocked', undefined],
    ['desktop_only', 'desktop_only', undefined],
    ['endpoint_not_allowed', 'not_allowed', undefined],
    ['header_not_allowed: authorization', 'not_allowed', undefined],
    ['Provider disconnected', 'overloaded', undefined],
    ['何か分からないエラー', 'unknown', undefined],
    ['', 'unknown', undefined],
  ]
  it.each(cases)('%s → %s', (raw, code, action) => {
    const e = explainError(raw, 'openrouter')
    expect(e.code).toBe(code)
    expect(e.action?.kind).toBe(action)
    // 元の文面は、そのまま残す
    expect(e.detail).toBe(raw)
  })
})

describe('アプリ本体の更新の失敗', () => {
  // Rust 側（src-tauri/src/update.rs）が返す「分類: 元の文面」の形
  const cases: [string, ErrorCode][] = [
    ['update_download: error sending request for url (https://example.com/latest.json)', 'update_download'],
    ['update_download: `Download request failed with status: 404 Not Found`', 'update_download'],
    ['update_signature: The signature could not be decoded', 'update_signature'],
    ['update_install: Access is denied. (os error 5)', 'update_install'],
    ['update_failed: no update found', 'update_failed'],
  ]
  it.each(cases)('%s → %s', (raw, code) => {
    const e = explainError(raw)
    expect(e.code).toBe(code)
    // 次の操作のボタンは無い（もう一度試すのは、お知らせのボタン）。元の文面は、そのまま残す
    expect(e.action).toBeUndefined()
    expect(e.detail).toBe(raw)
  })

  it('どの分類にも、日本語の原因と、次にすることがある', () => {
    for (const code of ['update_download', 'update_signature', 'update_install', 'update_failed'] as const) {
      expect(t.errorHelp[code].cause()).toMatch(/[ぁ-ん]/)
      expect(t.errorHelp[code].next).toMatch(/[ぁ-ん]/)
    }
  })
})

describe('画面から開ける外部のページ', () => {
  it('対応表に出てくるページは、すべて https の決まったページ', () => {
    expect(EXTERNAL_PAGES.length).toBeGreaterThan(8)
    for (const url of EXTERNAL_PAGES) {
      expect(url).toMatch(
        /^https:\/\/(openrouter\.ai|platform\.openai\.com|platform\.claude\.com|aistudio\.google\.com|platform\.deepseek\.com|console\.x\.ai|elevenlabs\.io|www\.recraft\.ai|dashboard\.bfl\.ai|platform\.tripo3d\.ai|www\.meshy\.ai)\//,
      )
    }
  })

  it('「OpenAI 互換」の接続先のエラーにも、その提供元のページへの案内が付く', () => {
    const credit = explainError('HTTP 402: Insufficient Balance', 'deepseek')
    expect(credit).toMatchObject({ code: 'no_credit', provider: 'DeepSeek（直接）', action: { kind: 'link', url: 'https://platform.deepseek.com/top_up', target: 'credits' } })
    expect(explainError('HTTP 401: Incorrect API key provided', 'xai')).toMatchObject({ code: 'invalid_key', action: { kind: 'settings' } })
  })
})

describe('返事が、途中で切れた・空だった', () => {
  it('途中で切れた応答は、「つながらなかった」とは分けて、説明する。記録（届いたイベントの数と種類）は、詳細に残る', () => {
    const raw = 'network: the response stream ended before it was complete [events=1 last=response.created state=in_progress text=0]'
    const e = explainError(raw, 'openai')
    expect(e.code).toBe('stream_cut')
    expect(e.detail).toBe(raw)
    expect(t.errorHelp.stream_cut.cause(e.provider ?? '')).toContain('途中で切れました')
    expect(explainError('network: connection refused', 'openai').code).toBe('network')
  })

  it('出力の上限を、考える分で使い切ったときは、設定を開くボタンを出す。何も書かなかったときは、もう一度送るように言う', () => {
    const limit = explainError('output_limit: no answer within the output limit (max 4096, used 4096, reasoning 4096)', 'openai')
    expect(limit.code).toBe('output_limit')
    expect(limit.action).toEqual({ kind: 'settings' })
    expect(t.errorHelp.output_limit.next).toContain('出力上限を上げて')
    expect(explainError('empty_reply: the model returned no text (output tokens 3)', 'google').code).toBe('empty_reply')
  })
})
