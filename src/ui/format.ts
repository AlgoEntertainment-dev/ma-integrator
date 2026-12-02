import { explainError } from '../app/errors'
import { t } from '../i18n'

export const fmtNum = (n: number): string => n.toLocaleString('ja-JP')

/** estimated = トークン数×単価で計算した推定（提供元が返した額ではない） */
export const fmtCost = (usd: number | undefined, estimated = false): string => {
  if (usd === undefined) return t.entry.costUnknown
  const amount = `$${usd.toFixed(usd !== 0 && usd < 0.01 ? 5 : 4)}`
  return estimated ? t.entry.costEstimated(amount) : amount
}

export const fmtMs = (ms: number | undefined): string => (ms === undefined ? '—' : t.common.seconds((ms / 1000).toFixed(1)))

/** 1トークンあたりの単価を、100万トークンあたりの表示にする */
export const fmtPricePerM = (perToken: number | undefined): string =>
  perToken === undefined ? t.seats.unknown : `$${(perToken * 1_000_000).toFixed(2)}`

/** エンジンやプロバイダーのエラーを、画面の文言に直す */
/**
 * 作業のカードに、中止の理由に添える短い文。エージェントのエラーは、アプリの中の分類の名前（agent_not_logged_in[codex] など）を出さず、
 * やさしい言葉の原因だけにする（詳しい手順は、カードの下の成果物の欄に出る）
 */
export function cardError(raw: string | undefined): string {
  const e = explainError(raw)
  if (e.code.startsWith('agent_')) return t.errorHelp[e.code].cause('')
  return fmtError(raw)
}

export function fmtError(raw: string | undefined): string {
  const msg = raw ?? ''
  if (msg === 'missing_api_key') return t.errors.missing_api_key
  for (const code of ['keys_locked', 'desktop_only', 'endpoint_not_allowed', 'header_not_allowed', 'plan_required'] as const) {
    if (msg === code || msg.endsWith(`: ${code}`) || msg.startsWith(`${code}:`)) return t.errors[code]
  }
  if (msg.startsWith('provider_not_configured')) return t.errors.provider_not_configured
  // 0.6.4（A）：送るコミットに、GitHub が断る大きさのファイルがある（送っていない）
  if (msg.startsWith('pr_large_file')) return t.large.pushBlocked(msg.replace(/^pr_large_file:\s*/, ''))
  if (msg.startsWith('refusal')) return `${t.errors.refusal}${t.common.paren(msg)}`
  if (msg.startsWith('blocked')) return `${t.errors.blocked}${t.common.paren(msg)}`
  if (/failed to fetch|networkerror|load failed|^network:/i.test(msg)) return `${t.errors.network}${t.common.paren(msg)}`
  return msg
}
