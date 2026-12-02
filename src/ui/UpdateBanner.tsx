import { useApp, installUpdate } from '../app/client'
import { explainError } from '../app/errors'
import { isBusy } from '../app/selectors'
import { t } from '../i18n'

/** 更新の確認・適用の失敗を、ほかのエラーと同じく「原因」と「次にすること」で出す。元の文面は「詳細」に残す */
export function UpdateError({ message }: { message: string }) {
  const e = explainError(message)
  const help = t.errorHelp[e.code]
  return (
    <div className="error-note" role="alert">
      <div className="error-cause">⚠ {help.cause('')}</div>
      <div className="error-next">{help.next}</div>
      {e.detail && (
        <details className="small muted">
          <summary>{t.errorHelp.detail}</summary>
          <div className="pre">{e.detail}</div>
        </details>
      )}
    </div>
  )
}

/** アプリ本体の更新のお知らせ。更新内容を見せて、ワンクリックで適用する */
export function UpdateBanner() {
  const update = useApp((s) => s.update)
  // 適用するとアプリが起動し直すので、実行中の作業があるあいだは押せないようにする
  const running = useApp((s) => s.conversations.some(isBusy))

  if (update.status === 'installing') {
    return (
      <div className="update-banner" role="status">
        <span>
          {t.update.installing(update.info.version)}
          {update.progress !== null ? ` ${Math.round(update.progress * 100)}%` : ''}
        </span>
        <progress value={update.progress ?? undefined} max={1} />
      </div>
    )
  }
  const info = update.status === 'available' ? update.info : update.status === 'error' ? update.info : undefined
  if (!info) return null
  return (
    <div className="update-banner" role="status">
      <div className="update-text">
        <strong>⬆ {t.update.available(info.version)}</strong>
        {update.status === 'error' && <UpdateError message={update.message} />}
        {info.notes && (
          <details className="small">
            <summary>{t.update.notes}</summary>
            <div className="pre">{info.notes}</div>
          </details>
        )}
      </div>
      <button className="primary" disabled={running} title={running ? t.update.waitForRun : undefined} onClick={installUpdate}>
        {update.status === 'error' ? t.update.retry : t.update.install}
      </button>
    </div>
  )
}
