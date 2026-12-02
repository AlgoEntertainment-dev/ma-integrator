import { isStreamCut } from '../engine'
import { GENERATOR_META, PROVIDER_META, providerMeta } from '../providers'

// エラーを「原因」と「次にすること」に直すための対応表。
// 各社のエラー（HTTP の状態コード、エラーの種類を表す印、文面）から、決まった分類に振り分ける。
// 画面に出す文言は i18n（errorHelp）にあり、ここでは分類と、次の操作（ボタンやリンク）だけを決める。

export type ErrorCode =
  | 'keys_locked'
  | 'missing_key'
  | 'invalid_key'
  | 'no_credit'
  | 'spend_limit'
  | 'permission'
  | 'model_not_found'
  | 'context_too_long'
  | 'rate_limit'
  | 'overloaded'
  | 'timeout'
  | 'server_error'
  | 'network'
  | 'stream_cut'
  | 'output_limit'
  | 'empty_reply'
  | 'refusal'
  | 'blocked'
  | 'desktop_only'
  | 'not_allowed'
  | 'bad_request'
  | 'update_download'
  | 'update_signature'
  | 'update_install'
  | 'update_failed'
  | 'agent_login'
  | 'agent_timeout'
  | 'agent_usage_limit'
  | 'agent_setup'
  | 'agent_consent'
  | 'agent_wsl'
  | 'agent_key_required'
  | 'agent_key_wsl'
  | 'agent_unsafe_mode'
  | 'cli_google_off'
  | 'cli_opt_in_off'
  | 'agent_prompt_too_long'
  | 'workspace_no_commits'
  | 'agent_admin'
  | 'agent_failed'
  | 'unknown'

/** 次の操作 */
export type ErrorAction =
  /** 設定画面を開く（キーの登録・本人確認） */
  | { kind: 'settings' }
  /** 各社のページを開く（残高の追加、利用上限の設定、キーの管理） */
  | { kind: 'link'; url: string; target: 'credits' | 'limits' | 'keys' }
  /** 新しい会話を始める */
  | { kind: 'new_conversation' }

export interface ExplainedError {
  code: ErrorCode
  /** 接続先の表示名（分かるときだけ） */
  provider?: string
  action?: ErrorAction
  /** 元のエラーの文面（詳しく見たい人のために、そのまま残す） */
  detail: string
}

interface Parsed {
  /** HTTP の状態コード */
  status?: number
  /** 各社がエラーの種類を表すのに使う印（OpenAI の code、Anthropic の type、Google の status など） */
  tag?: string
  message: string
}

/** `HTTP 429 [insufficient_quota]: You exceeded ...` の形を分解する */
export function parseError(raw: string): Parsed {
  const m = /^HTTP (\d{3})(?: \[([^\]]+)\])?(?:: ([\s\S]*))?$/.exec(raw)
  if (!m) return { message: raw }
  return { status: Number(m[1]), tag: m[2]?.toLowerCase(), message: m[3] ?? '' }
}

/**
 * 画面から開く外部のページ（キーの管理・残高の追加・利用上限）。接続先の定義に書いてある。
 * 実際に開けるのは、Rust 側が同じ定義のファイルから作る許可リストにあるページだけ。
 */
export const EXTERNAL_PAGES: string[] = [
  ...new Set([...PROVIDER_META, ...GENERATOR_META].flatMap((p) => (p.pages ? [p.pages.keys, p.pages.credits, p.pages.limits] : [])).filter((u): u is string => !!u)),
]

const has = (text: string, pattern: RegExp): boolean => pattern.test(text)

/**
 * エラーの分類の対応表。上から順に調べ、最初に当てはまったものを使う。
 * 状態コードだけでは決まらないもの（429 が「残高不足」か「混雑」か、など）は、印と文面で見分ける。
 */
const RULES: { code: ErrorCode; when: (e: Parsed, raw: string, providerId?: string) => boolean }[] = [
  // ---- アプリ本体の更新（Rust 側が「分類: 元の文面」の形で返す。src-tauri/src/update.rs） ----
  { code: 'update_download', when: (_e, raw) => raw.startsWith('update_download') },
  { code: 'update_signature', when: (_e, raw) => raw.startsWith('update_signature') },
  { code: 'update_install', when: (_e, raw) => raw.startsWith('update_install') },
  { code: 'update_failed', when: (_e, raw) => raw.startsWith('update_failed') },

  // ---- コーディングエージェント（Rust 側と、エンジンが「分類: 元の文面」の形で返す） ----
  { code: 'agent_login', when: (_e, raw) => raw.startsWith('agent_not_logged_in') },
  { code: 'agent_timeout', when: (_e, raw) => raw === 'agent_timeout' },
  { code: 'agent_usage_limit', when: (_e, raw) => raw.startsWith('agent_usage_limit') },
  { code: 'agent_consent', when: (_e, raw) => raw.startsWith('agent_needs_consent') },
  { code: 'agent_wsl', when: (_e, raw) => raw.startsWith('agent_wsl_unavailable') },
  { code: 'agent_key_required', when: (_e, raw) => raw.startsWith('agent_key_required') },
  { code: 'agent_key_wsl', when: (_e, raw) => raw.startsWith('agent_key_wsl_unsupported') },
  { code: 'agent_unsafe_mode', when: (_e, raw) => raw.startsWith('agent_unsafe_mode') },
  // 0.6.23：Google の CLI の席を、設定でオフにしてある（エンジンが cli_google_off[種類]、Rust 側が cli_google_off で返す）
  { code: 'cli_google_off', when: (_e, raw) => raw.startsWith('cli_google_off') },
  // 0.6.26：設定でオンにする CLI（0.6.34 から Kiro CLI だけ）の席を、設定でオフにしてある（エンジンが cli_opt_in_off[種類]、Rust 側が cli_opt_in_off で返す）
  { code: 'cli_opt_in_off', when: (_e, raw) => raw.startsWith('cli_opt_in_off') },
  { code: 'agent_prompt_too_long', when: (_e, raw) => raw.startsWith('agent_prompt_too_long') },
  { code: 'agent_admin', when: (_e, raw) => raw.startsWith('agent_admin_refused') },
  { code: 'workspace_no_commits', when: (_e, raw) => raw.startsWith('workspace_no_commits') },
  { code: 'agent_setup', when: (_e, raw) => /^(agent_unavailable|agent_not_registered|workspace_not_git|workspace_not_set|no_workspace|agent_spawn_failed|git_not_found|agent_bad_)/.test(raw) },
  { code: 'agent_failed', when: (_e, raw) => /^(agent_|dependency_conflict|git_failed|worktree_)/.test(raw) },

  // ---- アプリの中で起きるもの ----
  { code: 'keys_locked', when: (_e, raw) => raw === 'keys_locked' },
  { code: 'missing_key', when: (_e, raw) => raw === 'missing_api_key' },
  { code: 'desktop_only', when: (_e, raw) => raw === 'desktop_only' },
  { code: 'not_allowed', when: (_e, raw) => /^(endpoint_not_allowed|header_not_allowed|not_allowed|provider_not_configured)/.test(raw) },
  // 応答が、途中で切れた（終わりの合図が届かなかった）。「つながらなかった」とは、分ける
  { code: 'stream_cut', when: (_e, raw) => isStreamCut(raw) },
  // 返事が空：出力の上限を、考える分で使い切った／モデルが、何も書かなかった
  { code: 'output_limit', when: (_e, raw) => raw.startsWith('output_limit:') },
  { code: 'empty_reply', when: (_e, raw) => raw.startsWith('empty_reply:') },
  { code: 'network', when: (_e, raw) => /^network:|failed to fetch|networkerror|load failed/i.test(raw) },
  { code: 'refusal', when: (_e, raw) => raw.startsWith('refusal') },
  { code: 'blocked', when: (e, raw) => raw.startsWith('blocked') || (e.status === 403 && has(e.message, /moderation|flagged/i)) },

  // ---- キー ----
  {
    code: 'invalid_key',
    when: (e, raw) =>
      raw === 'invalid_key' ||
      e.status === 401 ||
      e.tag === 'invalid_api_key' ||
      e.tag === 'authentication_error' ||
      // Google は、無効なキーに 400 を返す
      has(e.message, /api key not valid|api_key_invalid|incorrect api key|invalid x-api-key/i),
  },

  // ---- お金 ----
  {
    code: 'spend_limit',
    when: (e) =>
      ['organization_spend_limit_exceeded', 'project_spend_limit_exceeded', 'organization_usage_limit_exceeded'].includes(e.tag ?? '') ||
      has(e.message, /spend limit|usage limit|monthly limit/i),
  },
  {
    code: 'no_credit',
    when: (e) =>
      e.status === 402 ||
      ['insufficient_quota', 'credit_balance_exhausted', 'billing_error', 'billing_not_active'].includes(e.tag ?? '') ||
      has(e.message, /credit balance is too low|insufficient credits|exceeded your current quota|prepay|payment required|more credits/i),
  },

  // ---- 要求の中身 ----
  {
    code: 'context_too_long',
    when: (e) =>
      e.status === 413 ||
      e.tag === 'context_length_exceeded' ||
      e.tag === 'request_too_large' ||
      has(e.message, /context length|context window|maximum context|prompt is too long|too many tokens|input is too long|exceeds? the (maximum|limit)/i),
  },
  {
    code: 'model_not_found',
    when: (e) =>
      e.status === 404 ||
      e.tag === 'model_not_found' ||
      e.tag === 'not_found_error' ||
      e.tag === 'not_found' ||
      has(e.message, /not a valid model|model.*(not found|does not exist|is not supported|has been deprecated|no longer available)|no endpoints found/i),
  },
  { code: 'permission', when: (e) => e.status === 403 || e.tag === 'permission_error' || e.tag === 'permission_denied' },

  // ---- 混雑・障害 ----
  {
    code: 'rate_limit',
    when: (e) => e.status === 429 || ['rate_limit_error', 'rate_limit_exceeded', 'resource_exhausted', 'slow_down'].includes(e.tag ?? ''),
  },
  { code: 'timeout', when: (e) => e.status === 408 || e.status === 504 || e.tag === 'timeout_error' || e.tag === 'deadline_exceeded' },
  {
    code: 'overloaded',
    when: (e) =>
      e.status === 529 ||
      e.status === 503 ||
      e.status === 502 ||
      ['overloaded_error', 'server_is_overloaded', 'service_unavailable_error', 'unavailable'].includes(e.tag ?? '') ||
      has(e.message, /overloaded|provider disconnected|temporarily unavailable/i),
  },
  { code: 'server_error', when: (e) => (e.status ?? 0) >= 500 || e.tag === 'api_error' || e.tag === 'internal' },
  { code: 'bad_request', when: (e) => e.status === 400 || e.tag === 'invalid_request_error' || e.tag === 'invalid_argument' },
]

function actionFor(code: ErrorCode, providerId?: string): ErrorAction | undefined {
  const pages = providerId ? providerMeta(providerId)?.pages : undefined
  switch (code) {
    case 'keys_locked':
    case 'missing_key':
    case 'invalid_key':
    // 出力上限は、設定画面で変える
    case 'output_limit':
      return { kind: 'settings' }
    case 'no_credit':
      return pages?.credits ? { kind: 'link', url: pages.credits, target: 'credits' } : undefined
    case 'spend_limit':
      return pages?.limits ? { kind: 'link', url: pages.limits, target: 'limits' } : undefined
    case 'permission':
      return pages?.keys ? { kind: 'link', url: pages.keys, target: 'keys' } : undefined
    case 'context_too_long':
      return { kind: 'new_conversation' }
    default:
      return undefined
  }
}

/** エラーを、原因の分類と、次の操作に直す。 */
export function explainError(raw: string | undefined, providerId?: string): ExplainedError {
  const detail = raw ?? ''
  const parsed = parseError(detail)
  const code = RULES.find((r) => r.when(parsed, detail, providerId))?.code ?? 'unknown'
  return { code, provider: providerId ? providerMeta(providerId)?.label : undefined, action: actionFor(code, providerId), detail }
}
