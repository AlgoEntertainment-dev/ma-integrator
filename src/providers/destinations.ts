// データの送り先：会社と、その会社の本拠の国（事実だけ。各社の公式の会社情報・プライバシーポリシーから。2026-11-18 に確かめた）。
// 名刺と設定の画面に「データの送り先」として出す。評価や勧めは書かない
import { t } from '../i18n'

export interface DataDestination {
  company: string
  /** 国の印（us・cn）。画面の言葉は t.settings.countries */
  country: string
}

/** 会社の ID（接続先の ID・名刺の会社の ID）→ 送り先 */
export const DATA_DESTINATIONS: Record<string, DataDestination> = {
  openai: { company: 'OpenAI', country: 'us' },
  anthropic: { company: 'Anthropic', country: 'us' },
  google: { company: 'Google', country: 'us' },
  openrouter: { company: 'OpenRouter', country: 'us' },
  deepseek: { company: 'DeepSeek', country: 'cn' },
  xai: { company: 'xAI', country: 'us' },
  meta: { company: 'Meta', country: 'us' },
  cursor: { company: 'Anysphere（Cursor）', country: 'us' },
  // 0.6.33：GitHub Copilot CLI・Kiro CLI（どちらも、ツールの会社を通って、モデルの会社へ）
  github: { company: 'GitHub（Microsoft）', country: 'us' },
  aws: { company: 'Amazon Web Services（Kiro）', country: 'us' },
}

/** 「会社（国）」の形の1行。分からなければ undefined */
export function destinationText(vendor: string | undefined): string | undefined {
  const d = vendor ? DATA_DESTINATIONS[vendor] : undefined
  return d ? t.settings.destination(d.company, t.settings.countries[d.country] ?? d.country) : undefined
}

/**
 * 席のデータの送り先。OpenRouter は、OpenRouter を通って、モデルの会社へ。
 * Cursor・OpenCode のエージェントや契約の席は、ツールの会社を通って、モデルの会社へ（OpenCode は、利用者の PC から、モデルの会社へ直接）
 */
export function seatDestination(providerId: string, modelVendor: string | undefined, tool?: string): string | undefined {
  const model = destinationText(modelVendor)
  if (providerId === 'openrouter') return [destinationText('openrouter'), model].filter(Boolean).join(' → ') || undefined
  if (tool === 'cursor') return [destinationText('cursor'), modelVendor !== 'cursor' ? model : undefined].filter(Boolean).join(' → ') || undefined
  // 0.6.33：GitHub Copilot CLI は GitHub を、Kiro CLI は AWS を通る
  const via = tool === 'copilot' ? 'github' : tool === 'kiro' ? 'aws' : undefined
  if (via) return [destinationText(via), modelVendor !== via ? model : undefined].filter(Boolean).join(' → ') || undefined
  return model
}
