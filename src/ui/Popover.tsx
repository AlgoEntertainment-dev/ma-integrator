import { useEffect, useRef, useState, type ReactNode } from 'react'

// 0.6.2（A・B）：押すと、その下に小さく開く枠（新着の一覧・会話の合計の内訳・「…」のメニュー）。
// 外を押すか Esc で閉じる。中身は、閉じる関数を受け取って作る（メニューの項目を押したら閉じるため）

export function Popover({
  label,
  title,
  className = '',
  buttonClass = '',
  align = 'end',
  disabled = false,
  children,
}: {
  label: ReactNode
  title?: string
  className?: string
  buttonClass?: string
  align?: 'start' | 'end'
  disabled?: boolean
  children: (close: () => void) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <span className={`popover-wrap${className ? ` ${className}` : ''}`} ref={ref}>
      <button type="button" className={buttonClass} title={title} aria-expanded={open} aria-haspopup="true" disabled={disabled} onClick={() => setOpen((o) => !o)}>
        {label}
      </button>
      {open && <div className={`popover ${align}`}>{children(() => setOpen(false))}</div>}
    </span>
  )
}
