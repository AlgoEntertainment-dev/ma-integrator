import { useState } from 'react'
import { isAgentSeat, isUnlimited, resolveMode } from '../engine'
import { t } from '../i18n'
import { startCompare } from '../app/client'
import { armLabel, comparisonArms, comparisonMarkdown, comparisonRows } from '../app/compare'
import type { Conversation, RunRecord } from '../app/types'

// 「効果を測る」の画面の部品：始めるボタン（費用の目安を出して、確かめてから）、実行の目印、結果の表と Markdown の書き出し。

/** 「効果を測る」を使えるか：マネージャー型で、エージェントの席があるとき（0.6.2：入力欄の横から「…」のメニューに移した） */
export const compareAvailable = (conv: Conversation): boolean => resolveMode(conv.mode, conv.seats.length) === 'manager' && conv.seats.some(isAgentSeat)

/** 費用の目安を出して確かめてから、始める。始めたら true */
export function confirmCompare(conv: Conversation, text: string): boolean {
  // 0.6.14：予算が無制限のときは、額でなく「無制限」と出す
  const usd = (v: number): string => (isUnlimited(conv.budgetUsd) ? t.limits.unlimited : `$${v.toFixed(2)}`)
  if (!window.confirm(t.compare.confirm(usd(conv.budgetUsd * 2), usd(conv.budgetUsd)))) return false
  startCompare(conv.id, text)
  return true
}

/** 実行の上に出す目印：この実行は、「効果を測る」の A（または B） */
export function CompareBadge({ run }: { run: RunRecord }) {
  if (!run.compare) return null
  return <div className="compare-badge small">{t.compare.badge(armLabel({ arm: run.compare.arm, run }))}</div>
}

/** 結果の表。B の実行（B がまだなら A の実行）の下に出す */
export function ComparePanel({ conv, run }: { conv: Conversation; run: RunRecord }) {
  const [note, setNote] = useState('')
  const comparison = conv.comparisons?.find((c) => c.id === run.compare?.id)
  if (!comparison || !run.compare) return null
  // 表は、後に始まったほうの実行の下に、1つだけ出す
  if (run.compare.arm === 'A' && comparison.b) return null
  const arms = comparisonArms(conv, comparison)
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(comparisonMarkdown(conv, comparison))
      setNote(t.export.copied)
    } catch {
      setNote(t.export.copyFailed)
    }
  }
  return (
    <div className="compare" role="region" aria-label={t.compare.title}>
      <h3>{t.compare.title}</h3>
      {!comparison.b && <p className="small muted">{t.compare.waitingB}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th />
              {arms.map((a) => (
                <th key={a.arm}>{armLabel(a)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {comparisonRows(arms).map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                {row.values.map((value, i) => (
                  <td key={i}>{value}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="small muted">{t.compare.note}</p>
      <div className="plan-actions">
        <button type="button" onClick={() => void copy()}>
          {t.compare.copy}
        </button>
        <span className="small muted" role="status">
          {note}
        </span>
      </div>
    </div>
  )
}
