import type { ReactNode } from 'react'
import { t } from '../i18n'

// 0.8.46：説明・注意書きは、ふだんは畳んでおく（分からない人が開いて読む）。持ち主の「アコーディオンみたいにしまっておいて」から
export function More({ children, summary }: { children: ReactNode; summary?: string }) {
  return (
    <details className="small muted more-hint">
      <summary>{summary ?? t.common.more}</summary>
      {children}
    </details>
  )
}
