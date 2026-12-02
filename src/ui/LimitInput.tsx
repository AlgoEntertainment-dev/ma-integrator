import { useEffect, useState } from 'react'
import { UNLIMITED } from '../engine'
import { t } from '../i18n'

/**
 * 0.6.14：上限の欄。数で決めるか、「無制限」（UNLIMITED）を選べる。
 * 数は、範囲の中のものだけを渡す（打っている途中の空や範囲の外は、渡さない）。「無制限」を外すと、前の数（無ければ既定）に戻す
 */
export function LimitInput({
  value,
  range,
  step,
  integer = true,
  onChange,
  label,
}: {
  value: number
  range: { min: number; max: number; default: number }
  step?: number
  integer?: boolean
  onChange: (v: number) => void
  label?: string
}) {
  const unlimited = value === UNLIMITED
  const [text, setText] = useState(unlimited ? '' : String(value))
  const [last, setLast] = useState(unlimited ? range.default : value)
  useEffect(() => {
    if (value !== UNLIMITED) {
      setText(String(value))
      setLast(value)
    }
  }, [value])
  return (
    <span className="limit-input">
      <input
        type="number"
        aria-label={label}
        min={range.min}
        max={range.max}
        step={step}
        disabled={unlimited}
        value={unlimited ? '' : text}
        onChange={(e) => {
          setText(e.target.value)
          const raw = Number(e.target.value)
          const v = integer ? Math.round(raw) : raw
          if (e.target.value.trim() !== '' && Number.isFinite(v) && v >= range.min && v <= range.max) onChange(v)
        }}
        onBlur={() => !unlimited && setText(String(value))}
      />
      <label className="limit-unlimited" title={t.limits.unlimitedHint}>
        <input type="checkbox" checked={unlimited} onChange={(e) => onChange(e.target.checked ? UNLIMITED : last)} />
        {t.limits.unlimited}
      </label>
    </span>
  )
}
