// DeepSeek の夜間の割引（オフピーク）。
// 2026-11 の DeepSeek の公式の料金表：混む時間（ピーク）は、平日（月〜金）の UTC 01:00〜04:00 と 06:00〜10:00。それ以外は、半額。
// 中国の祝日は、混む時間に入らない（割引になる）が、祝日の一覧は持っていないので、平日はいつも「混む時間」として数える
// （高いほうに倒す。ISSUES に書いた）。

/** 混む時間（UTC の時）。[始め, 終わり) */
const PEAK_HOURS_UTC: readonly [number, number][] = [
  [1, 4],
  [6, 10],
]

/** その時刻が、DeepSeek の夜間の割引の時間か */
export function deepseekOffPeak(at: Date): boolean {
  const day = at.getUTCDay()
  if (day === 0 || day === 6) return true
  const hour = at.getUTCHours()
  return !PEAK_HOURS_UTC.some(([from, to]) => hour >= from && hour < to)
}

/** 夜間の割引の倍率（混む時間は 1、それ以外は 0.5） */
export const DEEPSEEK_OFF_PEAK_RATE = 0.5

/** DeepSeek の、混む時間の単価（米ドル / 100万トークン）。夜間は、この半額 */
export const DEEPSEEK_PRICES: Record<string, { input: number; cachedInput: number; output: number }> = {
  'deepseek-flash': { input: 0.3, cachedInput: 0.006, output: 1.2 },
  'deepseek-v4-pro': { input: 1.32, cachedInput: 0.044, output: 3.96 },
}

/** モデルの名前から、DeepSeek の単価（提供元/モデル の形も読む。分からなければ、高いほうの v4-pro） */
export function deepseekPrice(model: string | undefined): { input: number; cachedInput: number; output: number } {
  const name = (model ?? '').toLowerCase().split('/').pop() ?? ''
  if (name.includes('flash')) return DEEPSEEK_PRICES['deepseek-flash']
  return DEEPSEEK_PRICES['deepseek-v4-pro']
}

/** トークン数から、DeepSeek の費用（米ドル）。at は、呼び出しが終わった時刻（夜間の割引を決める） */
export function deepseekCostUsd(model: string | undefined, used: { input: number; cached: number; output: number }, at: Date): number {
  const price = deepseekPrice(model)
  const rate = deepseekOffPeak(at) ? DEEPSEEK_OFF_PEAK_RATE : 1
  return ((used.input * price.input + used.cached * price.cachedInput + used.output * price.output) / 1_000_000) * rate
}
