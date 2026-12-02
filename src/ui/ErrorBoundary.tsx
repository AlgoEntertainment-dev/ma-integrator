import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react'
import { canManageAgents, closeConversationView, discoverAgents, useApp } from '../app/client'
import { clearCrashed, markCrashed } from '../app/crashes'
import { collectReport, componentPath, describeError, recordError } from '../app/report'
import { t } from '../i18n'

// 0.6.8（A）：画面の部品の失敗を受け止める所。失敗した区切りだけを「表示できませんでした」にして、ほかは使えるままにする。
// 失敗した内容（短い説明と場所）は、この画面の保存領域に控える（報告用の情報を写すときに使う。どこにも送らない）。

export type CrashSection = keyof typeof t.crash.sections

interface Props {
  section: CrashSection
  /** 会話の中の区切りなら、その会話（「この会話を閉じる」を出す） */
  convId?: string
  /** 失敗したら、その会話を「次の起動で自動では開かない」に控える（会話を開くと、すぐ描く区切り） */
  crashConv?: boolean
  /** 窓（設定など）なら、閉じる操作 */
  onClose?: () => void
  /** 出し方：block＝その場所に／overlay＝窓として／page＝画面いっぱい */
  variant?: 'block' | 'overlay' | 'page'
  children?: ReactNode
}

interface State {
  failed: boolean
  message: string
}

/** この起動のあいだに、表示に失敗した会話（控えを外さないため） */
const failedNow = new Set<string>()

export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, message: '' }

  static getDerivedStateFromError(error: unknown): State {
    return { failed: true, message: describeError(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const where = [t.crash.sections[this.props.section], componentPath(info.componentStack)].filter(Boolean).join(' / ')
    recordError(error, where)
    if (this.props.convId && this.props.crashConv) {
      failedNow.add(this.props.convId)
      markCrashed(this.props.convId)
    }
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return <CrashFallback {...this.props} message={this.state.message} />
  }
}

function CrashFallback({ section, convId, onClose, variant = 'block', message }: Props & { message: string }) {
  const box = (
    <div className={`crash crash-${variant}`} role="alert">
      <strong className="crash-title">{t.crash.title}</strong>
      <p className="small">{section === 'app' ? t.crash.bodyApp : t.crash.body(t.crash.sections[section])}</p>
      {message && (
        <p className="small muted crash-detail">
          {t.crash.detail}
          {t.common.colon}
          {message}
        </p>
      )}
      <div className="crash-actions">
        <button type="button" className="primary" onClick={() => location.reload()}>
          {t.crash.reload}
        </button>
        {convId && (
          <button type="button" onClick={() => closeConversationView(convId)}>
            {t.crash.closeConversation}
          </button>
        )}
        {onClose && (
          <button type="button" onClick={onClose}>
            {t.crash.close}
          </button>
        )}
        <CopyReportButton />
      </div>
    </div>
  )
  if (variant === 'overlay') return <div className="overlay">{box}</div>
  return box
}

/**
 * 0.6.8（A3）：会話を開いて、しばらく失敗しなければ、「自動では開かない」の控えを外す。
 * 受け止める所の内側に置く（失敗したら、ここは消えるので、外さない）
 */
export function CrashClear({ convId }: { convId: string }) {
  useEffect(() => {
    const timer = setTimeout(() => {
      if (!failedNow.has(convId)) clearCrashed(convId)
    }, 3000)
    return () => clearTimeout(timer)
  }, [convId])
  return null
}

/** 0.6.8（B）：報告用の情報を、クリップボードに写す（どこにも送らない） */
export function CopyReportButton({ withHint }: { withHint?: boolean }) {
  const [status, setStatus] = useState<'idle' | 'busy' | 'copied' | 'failed'>('idle')
  // 写せなかったときに、手で写せるように出す文
  const [manual, setManual] = useState('')
  const copy = async (): Promise<void> => {
    setStatus('busy')
    setManual('')
    let text = ''
    try {
      text = await collectReport({ appVersion: useApp.getState().appVersion, discover: canManageAgents() ? discoverAgents : undefined })
      // クリップボードが答えないとき（窓が前に出ていない、など）に、待ち続けない
      await Promise.race([navigator.clipboard.writeText(text), new Promise((_, reject) => setTimeout(() => reject(new Error('clipboard_timeout')), 5000))])
      setStatus('copied')
    } catch {
      setManual(text)
      setStatus('failed')
    }
  }
  return (
    <>
      <button type="button" disabled={status === 'busy'} title={t.report.hint} onClick={() => void copy()}>
        {status === 'busy' ? t.report.copying : t.report.button}
      </button>
      {status === 'copied' && (
        <span className="small muted" role="status">
          {t.report.copied}
        </span>
      )}
      {status === 'failed' && (
        <span className="small error-text" role="status">
          {t.report.failed}
          {manual && t.report.manual}
        </span>
      )}
      {status === 'failed' && manual && <textarea className="report-manual" readOnly rows={7} value={manual} onFocus={(e) => e.currentTarget.select()} />}
      {withHint && <p className="small muted">{t.report.hint}</p>}
    </>
  )
}

/** 前に表示できなかった会話を、自動では開かなかったときの知らせ（会話を何も開いていないとき） */
export function SkippedNote() {
  return <p className="muted pad">{t.crash.skipped}</p>
}
