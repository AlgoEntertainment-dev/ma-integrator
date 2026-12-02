import { useState } from 'react'
import { INTEGRATION_KEY, type TaskState } from '../engine'
import { t } from '../i18n'
import { allowPlay, canPlay, playSecretsOk, playSendBack, updateSettings, useApp, wsPlaySecretsOk, wsPlayStop } from '../app/client'
import { canSendBack, sendBackTargets, type PlayState } from '../app/play'
import type { Conversation, RunRecord } from '../app/types'
import { isRunOpen } from '../engine'
import { SecretsPlayNote } from './EnvSecrets'

// 作ったものを開く・止めるのは、チャットで頼んだときだけ（0.6.16 で開くボタン、0.6.17 で動いているものの箱と「止める」をやめた）。
// 開いた・止まったことは、発言の下の1行で知らせる。画面に出すのは、ボタンが要る2つだけ：
// 初めての作業場所で動かすことへの同意と、秘密を渡さずに動かしたときの、書き換わった台本の確かめ。

/** 始められなかった理由を、短い文にする */
export function playError(error: string): { text: string; engine?: string } {
  const unsupported = /^play_unsupported:\s*(\w+)/.exec(error)
  if (unsupported) {
    const engine = t.play.unsupportedName[unsupported[1]] ?? unsupported[1]
    return { text: t.play.errors.unsupported(engine), engine }
  }
  const known = t.play.errors[error as keyof typeof t.play.errors]
  if (typeof known === 'string') return { text: known }
  return { text: t.play.errors.other(error.slice(0, 200)) }
}

/** 同意のカード（初めての作業場所で動かす前） */
function ConsentCard({ conv, onCancel }: { conv: Conversation; onCancel?: () => void }) {
  return (
    <div className="consent-box small">
      <strong>⚠ {t.play.consentTitle}</strong>
      <p>{t.play.consentBody}</p>
      <SecretsPlayNote conv={conv} />
      <div className="plan-actions">
        <button type="button" className="primary" onClick={() => void allowPlay(conv.id)}>
          {t.play.consentAllow}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel}>
            {t.common.cancel}
          </button>
        )}
      </div>
    </div>
  )
}

/** 秘密を渡さずに動かしたときの、書き換わった台本の確かめ */
function SecretsHeldCard({ files, onOk }: { files: string[]; onOk: () => void }) {
  return (
    <div className="consent-box small">
      <strong>🔑 {t.play.secretsHeld}</strong>
      <ul className="secrets-held">
        {files.map((f) => (
          <li key={f}>
            <code>{f}</code>
          </li>
        ))}
      </ul>
      <div className="muted">{t.board.secretsAsk.hint}</div>
      <div className="plan-actions">
        <button type="button" onClick={onOk}>
          {t.play.secretsOk}
        </button>
      </div>
    </div>
  )
}

/** 画面に聞くことがあるか（同意を待っている・秘密を渡さずに動いている） */
export const playNeedsAnswer = (play: PlayState | undefined): boolean =>
  play?.status === 'consent' || ((play?.status === 'running' || play?.status === 'starting') && (play.secretsHeld?.length ?? 0) > 0)

/** 0.6.15：作業場所そのもの（取り込んだあと）を開くときに、画面で聞くこと（会話の下）。聞くことが無ければ、何も出さない */
export function WorkspacePlayBox({ conv }: { conv: Conversation }) {
  const play = conv.wsPlay
  if (!canPlay() || !playNeedsAnswer(play)) return null
  return (
    <div className="play-box ws-play" role="region" aria-label={t.play.askTitle}>
      <div className="small muted">{conv.workspace?.path ?? ''}</div>
      {play!.status === 'consent' ? <ConsentCard conv={conv} onCancel={() => wsPlayStop(conv.id)} /> : <SecretsHeldCard files={play!.secretsHeld!} onOk={() => wsPlaySecretsOk(conv.id)} />}
    </div>
  )
}

/**
 * 実行の成果（作業用のコピー）を開くときに、画面で聞くこと（同意・秘密の確かめ）と、人の差し戻し。
 * taskKey は、作業用のコピーの名前（全部を合わせたものは integ）。task は、その作業（差し戻し先）。全部を合わせたものでは、差し戻し先を選ぶ
 */
export function PlayBox({ conv, run, taskKey, task }: { conv: Conversation; run: RunRecord; taskKey: string; task?: TaskState }) {
  const play: PlayState | undefined = run.play?.[taskKey]
  const [notes, setNotes] = useState('')
  const targets = task ? (canSendBack(run, task) ? [task] : []) : sendBackTargets(run)
  const [target, setTarget] = useState('')
  if (!canPlay()) return null
  const whole = taskKey === INTEGRATION_KEY
  const busy = conv.runs.some((r) => isRunOpen(r.status))
  const chosen = targets.find((s) => s.taskId === target) ?? targets[targets.length - 1]
  const ask = playNeedsAnswer(play)
  if (!ask && targets.length === 0) return null
  return (
    <div className="play-box" role="region" aria-label={whole ? t.play.askTitleWhole : t.play.askTitle}>
      {ask && (play!.status === 'consent' ? <ConsentCard conv={conv} /> : <SecretsHeldCard files={play!.secretsHeld!} onOk={() => playSecretsOk(conv.id, run.id, taskKey)} />)}
      {targets.length > 0 && (
        <details className="small play-send-back">
          <summary>{t.play.sendBack}</summary>
          <p className="muted">{t.play.sendBackHint}</p>
          {!task && targets.length > 1 && (
            <label className="key-row">
              <span>{t.play.sendBackTarget}</span>
              <select value={chosen?.taskId ?? ''} onChange={(e) => setTarget(e.target.value)}>
                {targets.map((s) => (
                  <option key={s.taskId} value={s.taskId}>
                    {s.taskId}
                  </option>
                ))}
              </select>
            </label>
          )}
          <textarea rows={3} value={notes} maxLength={4000} onChange={(e) => setNotes(e.target.value)} aria-label={t.play.sendBack} />
          <div className="plan-actions">
            <button
              type="button"
              disabled={busy || !notes.trim() || !chosen}
              onClick={() => {
                if (!chosen) return
                playSendBack(conv.id, run.id, chosen.taskId, notes.trim())
                setNotes('')
              }}
            >
              {t.play.sendBackButton}
            </button>
          </div>
        </details>
      )}
    </div>
  )
}

/** 設定：作ったもの（Web のもの）を開く場所（0.6.16：終わったら自動で開くのは、やめた。開くのはチャットで頼んだときだけ） */
export function PlaySettings() {
  const settings = useApp((s) => s.settings)
  return (
    <>
      <h4>{t.play.settingsTitle}</h4>
      <p className="small muted">{t.play.settingsHint}</p>
      <label className="key-row">
        <span>{t.play.openWhere}</span>
        <select value={settings.playOpen ?? 'window'} onChange={(e) => updateSettings({ playOpen: e.target.value === 'browser' ? 'browser' : 'window' })}>
          {(['window', 'browser'] as const).map((w) => (
            <option key={w} value={w}>
              {t.play.where[w]}
            </option>
          ))}
        </select>
      </label>
    </>
  )
}
