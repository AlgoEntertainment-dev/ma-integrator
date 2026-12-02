import type { ModelInfo } from '../engine'
import { providerMeta } from '../providers'

// 各社のキーを直接登録したときの料金の推定に使う対応付け。
// 単価はコードに書かず、OpenRouter のモデル一覧（キーなしで取得できる公開の一覧）を価格表として使う。
// 対応が1つに決まらないモデルは「不明」のままにする（間違った単価で計算しない）。

/** 表記の違いをそろえる：小文字にし、"." を "-" にする（例：claude-opus-4.5 と claude-opus-4-5） */
const canonical = (id: string): string => id.toLowerCase().replace(/\./g, '-')

/** 末尾の日付（-20251101 や -2024-08-06）を外す */
const withoutDate = (id: string): string => id.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')

/**
 * 各社のモデルIDに対応する OpenRouter のモデルを探す。
 * 1. 表記をそろえて完全に一致するもの
 * 2. 無ければ、各社のIDから末尾の日付を外して一致するもの
 * どちらも、候補がちょうど1つのときだけ採用する。
 * ":batch" や ":free" などの別料金の変種は、価格表として使わない。
 */
export function matchOpenRouterModel(
  providerId: string,
  modelId: string,
  openRouterModels: ModelInfo[],
): ModelInfo | undefined {
  // 各社の接続先 → OpenRouter のモデルIDの接頭辞（接続先の定義に書いてある）
  const prefix = providerMeta(providerId)?.openRouterPrefix
  if (!prefix || !modelId) return undefined
  const candidates = openRouterModels.filter(
    (m) =>
      m.id.startsWith(prefix) && !m.id.includes(':') && m.promptPrice !== undefined && m.completionPrice !== undefined,
  )
  const find = (key: string): ModelInfo | undefined => {
    const hits = candidates.filter((m) => canonical(m.id.slice(prefix.length)) === key)
    return hits.length === 1 ? hits[0] : undefined
  }
  const key = canonical(modelId)
  const exact = find(key)
  if (exact) return exact
  const base = withoutDate(key)
  return base === key ? undefined : find(base)
}
