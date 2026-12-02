import { useEffect, useRef, useState, type InputHTMLAttributes, type TextareaHTMLAttributes } from 'react'
import { left, newDraft, received, typed, type Draft } from './draft'

// 文字を打つ入力欄（1行と、複数行）。エンジンが持っている値を、手元の下書きを通して編集する（くわしくは draft.ts）。
// 日本語の変換の途中では、エンジンに送らない。エンジンから戻ってきた値で、打っている途中の文字を、差し替えない。

interface DraftProps {
  /** エンジンが持っている、いまの値 */
  value: string
  /** 打った値を、エンジンに送る */
  onCommit: (value: string) => void
}

function useDraft({ value, onCommit }: DraftProps) {
  const [draft, setDraft] = useState<Draft>(() => newDraft(value))
  // いちばん新しい下書き（イベントの中で、続けて使うため）
  const current = useRef(draft)
  const composing = useRef(false)
  const focused = useRef(false)
  const apply = (next: Draft): void => {
    current.current = next
    setDraft(next)
  }

  // エンジンから、値が届いた
  useEffect(() => {
    const next = focused.current ? received(current.current, value, composing.current) : left(value)
    if (next !== current.current) apply(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])

  const type = (text: string): void => {
    const result = typed(current.current, text, composing.current)
    apply(result.draft)
    if (result.commit !== undefined) onCommit(result.commit)
  }

  return {
    value: draft.local,
    onChange: (e: { target: { value: string } }) => type(e.target.value),
    onCompositionStart: () => {
      composing.current = true
    },
    onCompositionEnd: (e: { currentTarget: { value: string } }) => {
      composing.current = false
      // 変換が確定した：ここで、まとめて送る
      type(e.currentTarget.value)
    },
    onFocus: () => {
      focused.current = true
    },
    onBlur: () => {
      focused.current = false
      composing.current = false
      // 送ったものが、まだ戻ってきていないあいだは、そのままにする（戻ってきたところで、そろう）
      if (current.current.pending.length === 0) apply(left(value))
    },
  }
}

type InputProps = DraftProps & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onCompositionStart' | 'onCompositionEnd' | 'onFocus' | 'onBlur'>
type AreaProps = DraftProps & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange' | 'onCompositionStart' | 'onCompositionEnd' | 'onFocus' | 'onBlur'>

/** 1行の入力欄 */
export function DraftInput({ value, onCommit, ...rest }: InputProps) {
  return <input {...rest} {...useDraft({ value, onCommit })} />
}

/** 複数行の入力欄 */
export function DraftArea({ value, onCommit, ...rest }: AreaProps) {
  return <textarea {...rest} {...useDraft({ value, onCommit })} />
}
