// 文字を打つ入力欄の、下書きの持ち方（状態は持たない。計算だけ）。
//
// 席の表示名や、役割の指示は、エンジン（コア）が持っている。打った文字は、コマンドとしてエンジンに送り、
// エンジンから戻ってきた値が、画面に出る。この行き来には、少し時間がかかる。
// 入力欄に、戻ってきた値を、そのまま出していると、
// - 日本語の変換の途中で、値が差し替わって、文字がおかしくなる（変換が途中で確定する、同じ文字が二重に入る）
// - 速く打つと、少し前の値が戻ってきて、打った文字が消える
// そこで、入力欄は、手元の下書きを出す。エンジンには、変換が確定したときにだけ送る。
// 戻ってきた値が「自分が送ったもの」なら、下書きは変えない。「自分が送っていないもの」（ほかの画面での変更、テンプレートの当てはめ）なら、取り込む。

export interface Draft {
  /** 入力欄に出している文字 */
  local: string
  /** エンジンに送って、まだ戻ってきていない値（送った順） */
  pending: string[]
}

export const newDraft = (value: string): Draft => ({ local: value, pending: [] })

/** 打った。composing は、日本語の変換の途中か。commit があれば、その値を、エンジンに送る */
export function typed(draft: Draft, value: string, composing: boolean): { draft: Draft; commit?: string } {
  // 変換の途中は、手元にだけ持つ（途中の文字を、送らない）
  if (composing) return { draft: { ...draft, local: value } }
  // 同じ値を、続けては送らない（変換の確定のときに、同じ知らせが2回届くブラウザがある）
  if (draft.pending[draft.pending.length - 1] === value) return { draft: { ...draft, local: value } }
  return { draft: { local: value, pending: [...draft.pending, value] }, commit: value }
}

/** エンジンから、値が届いた（または、最初の値）。composing は、変換の途中か */
export function received(draft: Draft, external: string, composing: boolean): Draft {
  const at = draft.pending.indexOf(external)
  // 自分が送ったものが、戻ってきた：下書きは、そのまま（それより前に送ったぶんは、もう届いたものとする）
  if (at >= 0) return { ...draft, pending: draft.pending.slice(at + 1) }
  if (external === draft.local) return draft.pending.length === 0 ? draft : { ...draft, pending: [] }
  // 自分が送っていない値：ほかの画面が変えた・テンプレートを当てはめた、など。変換の途中は、待つ（確定したときに、打ったほうが残る）
  if (composing) return draft
  return { local: external, pending: [] }
}

/** 入力欄を離れた：エンジンの値にそろえる（エンジンが受け付けなかった値を、出したままにしない） */
export function left(external: string): Draft {
  return { local: external, pending: [] }
}
