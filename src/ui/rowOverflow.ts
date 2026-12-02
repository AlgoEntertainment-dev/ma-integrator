import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

// 0.6.2（B）：席の帯を、狭い窓でも1行に収める。入りきらない札を隠し、「…」から開けるようにする。
// 札の幅は、見えていたときに測って覚える（隠した札は、覚えた幅で数える）。

/** 収めるために隠す札を決める（純粋な計算。テストする）。drop の順に隠す */
export function pickHidden(widths: Map<string, number>, items: string[], drop: string[], available: number, gap: number, moreWidth: number): Set<string> {
  let total = items.reduce((sum, id) => sum + (widths.get(id) ?? 0) + gap, 0)
  const hidden = new Set<string>()
  if (total <= available) return hidden
  // 「…」の幅も入るように、隠していく
  for (const id of drop) {
    if (total + moreWidth + gap <= available) break
    if (!items.includes(id)) continue
    hidden.add(id)
    total -= (widths.get(id) ?? 0) + gap
  }
  return hidden
}

const same = (a: Set<string>, b: Set<string>): boolean => a.size === b.size && [...a].every((x) => b.has(x))

/**
 * row の中の `data-ov` の札を、drop の順に隠して、1行に収める。`data-fixed` の札は、いつも出す（幅だけ数える）。
 * items は、いま出す札の全部（並んだ順）
 */
export function useRowOverflow(row: RefObject<HTMLElement | null>, items: string[], drop: string[]): Set<string> {
  const widths = useRef(new Map<string, number>())
  const [hidden, setHidden] = useState<Set<string>>(() => new Set())
  const latest = useRef({ items, drop, hidden })
  latest.current = { items, drop, hidden }

  const compute = (): void => {
    const el = row.current
    if (!el) return
    for (const child of el.querySelectorAll<HTMLElement>('[data-ov]')) {
      const w = child.getBoundingClientRect().width
      if (w > 0) widths.current.set(child.dataset.ov ?? '', w)
    }
    const style = getComputedStyle(el)
    const gap = parseFloat(style.columnGap) || 6
    const fixed = [...el.querySelectorAll<HTMLElement>('[data-fixed]')].reduce((sum, c) => sum + c.getBoundingClientRect().width + gap, 0)
    const available = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - fixed
    const { items: now, drop: order, hidden: before } = latest.current
    const next = pickHidden(widths.current, now, order, available, gap, 36)
    if (!same(next, before)) setHidden(next)
  }

  // 描くたびに測る（札の中身が変わると、幅も変わる）。変わったときだけ、描き直す
  useLayoutEffect(compute)
  useEffect(() => {
    const el = row.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => compute())
    observer.observe(el)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row])
  return hidden
}
