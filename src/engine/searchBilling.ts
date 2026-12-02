/**
 * Google の検索の料金の数え方が、「検索を使った呼び出し1回ごと」のモデルか（Gemini 2.5 以前）。
 * Gemini 3 以降は、「検索の言葉1つごと」に数える。公式の料金表（2026-11）による
 */
export function googleSearchPerPrompt(modelId: string): boolean {
  return /(^|\/)gemini-[12][.-]/.test(modelId)
}
