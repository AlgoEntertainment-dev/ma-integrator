// 0.6.8（A3）：表示に失敗した会話を控える（この画面の保存領域にだけ）。
// 控えた会話は、次の起動で自動では開かない（開いて、また失敗する、をくり返さない）。人が選べば開く。
// 開いて、しばらく失敗しなければ、控えを外す。

const KEY = 'maic.crashedConversations'
/** 控えておく数の上限（古いものから外す） */
const MAX = 20

const storage = (): Storage | undefined => {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

let cache: string[] | null = null

export function crashedConversations(): string[] {
  if (cache) return cache
  try {
    const raw = storage()?.getItem(KEY)
    const v: unknown = raw ? JSON.parse(raw) : []
    cache = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(-MAX) : []
  } catch {
    cache = []
  }
  return cache
}

function save(list: string[]): void {
  cache = list
  try {
    if (list.length === 0) storage()?.removeItem(KEY)
    else storage()?.setItem(KEY, JSON.stringify(list))
  } catch {
    // 控えられなくても、この画面のあいだは覚えている
  }
}

export const isCrashed = (id: string): boolean => crashedConversations().includes(id)

export function markCrashed(id: string): void {
  const list = crashedConversations().filter((x) => x !== id)
  save([...list, id].slice(-MAX))
}

export function clearCrashed(id: string): void {
  const list = crashedConversations()
  if (list.includes(id)) save(list.filter((x) => x !== id))
}

/** 自動で開いてよい、最初の会話（控えた会話は飛ばす）。無ければ null */
export function firstOpenable(ids: string[], skip?: string): string | null {
  const crashed = crashedConversations()
  return ids.find((id) => id !== skip && !crashed.includes(id)) ?? null
}
