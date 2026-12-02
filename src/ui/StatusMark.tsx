// 0.6.1（C）：様子の印を、席のタブ・作業のカード・ブラウザのタブで、そろえる。
// 色だけで分けない（色が見分けにくい人のため、形も変える）：● 動いている／▲ 人が見る／✓ 終わった／■ 止めた／○ 待ち・なし

export type StatusTone = 'active' | 'attention' | 'done' | 'stopped' | 'idle'

const SHAPE: Record<StatusTone, string> = { active: '●', attention: '▲', done: '✓', stopped: '■', idle: '○' }

/** 席のタブの様子（作業中・確認中・直し中・待ち・終わった・作業なし） */
export function seatTone(status: string): StatusTone {
  if (status === 'working' || status === 'reviewing' || status === 'fixing') return 'active'
  if (status === 'done') return 'done'
  return 'idle'
}

/** 席の帯の札の様子（タブの様子に、人に聞いているところを足したもの） */
export function seatBarTone(status: string): StatusTone {
  return status === 'asking' ? 'attention' : seatTone(status)
}

/** 作業のカードの様子（待ち・作業中・確認中・差し戻し・確認不能・完了・中止・中断） */
export function taskTone(status: string): StatusTone {
  if (status === 'working' || status === 'reviewing') return 'active'
  if (status === 'rejected' || status === 'unverified' || status === 'interrupted') return 'attention'
  if (status === 'done') return 'done'
  if (status === 'aborted') return 'stopped'
  return 'idle'
}

/** ブラウザのタブの様子（AI が使っている・人が止めている・止めた） */
export function browserTone(tab: { stopped?: boolean; paused?: boolean }): StatusTone {
  if (tab.stopped) return 'stopped'
  if (tab.paused) return 'attention'
  return 'active'
}

export function StatusMark({ tone, label, className = '', compact = false }: { tone: StatusTone; label: string; className?: string; compact?: boolean }) {
  // compact：形だけを出す（狭い場所。言葉は、読み上げと、指を乗せたときに出す）
  if (compact)
    return (
      <span className={`state-mark compact ${tone}${className ? ` ${className}` : ''}`} title={label} aria-label={label} role="img">
        {SHAPE[tone]}
      </span>
    )
  return (
    <span className={`state-mark ${tone}${className ? ` ${className}` : ''}`}>
      <span className="state-shape" aria-hidden="true">
        {SHAPE[tone]}
      </span>
      {label}
    </span>
  )
}
