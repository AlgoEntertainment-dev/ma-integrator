import { useState } from 'react'
import { CLI_PROVIDER_ID, contextWarnings, resolveMode, viewForMode, type AttachmentRef, type Seat } from '../engine'
import { t } from '../i18n'
import { discardAttachment, openSettings, send, steerNow, stop, queueMessage, unqueueMessage, useApp } from '../app/client'
import { attachmentBlocker, isBusy, modelInfoFor, sendBlocker } from '../app/selectors'
import type { Conversation } from '../app/types'
import { AttachButtons, AttachmentChips, skipNote } from './Attachments'
import { useComposerText } from '../app/composerText'
import { steerWay } from '../app/queue'
import { fmtNum } from './format'
import { DesignPick } from './Browser'
import { IssuePick } from './Issues'
import { ComposerExtraButtons, ComposerExtraPanel } from './ControlPanel'
import { ScheduleHint } from './Schedule'

export function Composer({ conv }: { conv: Conversation }) {
  // 書きかけの依頼（会話ごと。「…」のメニューの「効果を測る」からも読む）
  const [text, setText] = useComposerText(conv.id)
  // これから送る添付（会話ごと）。送るか、外すまで、ここに持つ
  const [pending, setPending] = useState<{ convId: string; items: AttachmentRef[] }>({ convId: conv.id, items: [] })
  const [note, setNote] = useState('')
  // 0.6.60：入力欄の下の「記憶」「作業場所・予算」で開いている欄（会話を替えたら閉じる）
  const [extra, setExtra] = useState<{ convId: string; which: '' | 'more' | 'memory' }>({ convId: conv.id, which: '' })
  const openExtra = extra.convId === conv.id ? extra.which : ''
  const toggleExtra = (which: 'more' | 'memory'): void => setExtra({ convId: conv.id, which: openExtra === which ? '' : which })
  const attachments = pending.convId === conv.id ? pending.items : []
  const keys = useApp((s) => s.keys)
  const models = useApp((s) => s.models)
  const busy = isBusy(conv)
  // 0.6.36：作業中（か、マネージャーが判断を待っている）あいだも書ける。「いま伝える」と「終わったら送る」
  const way = steerWay(conv)
  const live = busy || way === 'manager'
  const queued = conv.queued ?? []
  // 添付を受け取れない席があるときは、送る前に知らせる（どの席の、どのファイルか）
  const blocked = attachmentBlocker(conv, attachments, models)
  const blocker = sendBlocker(conv, keys, models) ?? (blocked ? t.attach.cannotSend(blocked.seat.name, blocked.ref.name, t.attach.problems[blocked.problem]) : null)

  // 0.6.6（C）：はじめて使う PC で、使える AI が1つも無い（キーが無く、ログインしてある CLI も無い）ときは、何をすればいいかを出す
  const cliList = models[CLI_PROVIDER_ID]
  const firstSteps = !keys.locked && !Object.values(keys.ready).some(Boolean) && cliList?.status === 'ready' && cliList.list.length === 0
  const contextLengthOf = (seat: Seat): number | undefined => modelInfoFor(seat, models)?.contextLength
  const view = viewForMode(resolveMode(conv.mode, conv.seats.length))
  // 直前の応答の入力トークン数を基準に、そのあと足された分と、入力中の文章を上乗せして見込む
  const warnings = contextWarnings(conv.seats, conv.entries, view, contextLengthOf, { draft: text })

  const submit = (): void => {
    if (blocker || (!text.trim() && attachments.length === 0)) return
    send(conv.id, text, attachments)
    setText('')
    setPending({ convId: conv.id, items: [] })
    setNote('')
  }
  const later = (): void => {
    if (!text.trim()) return
    queueMessage(conv.id, text)
    setText('')
  }
  const now = (): void => {
    if (!text.trim() || way === 'none') return
    steerNow(conv.id, text)
    setText('')
  }
  const remove = (id: string): void => {
    discardAttachment(conv.id, id)
    setPending({ convId: conv.id, items: attachments.filter((a) => a.id !== id) })
  }

  return (
    <div className="composer">
      {warnings.map((w) => (
        <div key={w.seatId} className="warning small">
          ⚠ {t.conversation.contextWarning(w.seatName, fmtNum(w.estimatedTokens), fmtNum(w.contextLength))}
          {t.conversation.contextBasis[w.basis]}
        </div>
      ))}
      {blocker && !live && !firstSteps && <div className="warning small">{blocker}</div>}
      {blocker && !busy && firstSteps && (
        <div className="warning small" role="status">
          {t.firstSteps.text}{' '}
          <button type="button" className="link" onClick={() => openSettings(true, 'plan')}>
            {t.firstSteps.open}
          </button>
        </div>
      )}
      {note && <div className="warning small pre">{note}</div>}
      {queued.length > 0 && (
        <div className="composer-queue small">
          <div className="muted">{t.composer.queued(queued.length)}</div>
          {queued.map((q) => (
            <div key={q.id} className="composer-queue-item">
              <span className="composer-queue-text">{q.text.replace(/\s+/g, ' ').slice(0, 140)}</span>
              {/* 動いていないとき（アプリを開き直したあとなど）は、ここから送れる */}
              {!live && !blocker && (
                <button
                  type="button"
                  className="link small"
                  onClick={() => {
                    unqueueMessage(conv.id, q.id)
                    send(conv.id, q.text)
                  }}
                >
                  {t.composer.queuedSend}
                </button>
              )}
              <button type="button" className="link small" onClick={() => unqueueMessage(conv.id, q.id)}>
                {t.composer.queuedRemove}
              </button>
            </div>
          ))}
        </div>
      )}
      {openExtra && <ComposerExtraPanel conv={conv} which={openExtra} />}
      {/* 0.6.65：「毎朝9時に…」のような文なら、決まった時間にできると知らせる（送るのは、ふだんどおりでもよい） */}
      {!live && <ScheduleHint conv={conv} text={text} onSaved={() => setText('')} />}
      <AttachmentChips items={attachments} onRemove={remove} />
      {attachments.length > 0 && <div className="small muted">{t.attach.resendNote}</div>}
      {/* 0.6.24：添付・デザインモード・Issue を、1段に並べる（開いたものは、その段の全部の幅を使う） */}
      <div className="composer-tools">
        <AttachButtons
          conv={conv}
          disabled={busy}
          onPicked={(result) => {
            setPending({ convId: conv.id, items: [...attachments, ...result.attached].slice(0, 10) })
            setNote(skipNote(result))
          }}
        />
        {/* 0.6.24：デザインモード（内蔵ブラウザで部品を選んで、この欄に入れる） */}
        <DesignPick convId={conv.id} disabled={busy} />
        {/* 0.6.60：記憶と、作業場所・予算（前は、上の AI の帯の右の端）。0.6.61：添付と同じ形で、すぐ横に */}
        <ComposerExtraButtons conv={conv} open={openExtra} onToggle={toggleExtra} />
        {/* 0.6.24：GitHub の Issue から（選ぶと、この欄に入る） */}
        <IssuePick conv={conv} disabled={busy} />
      </div>
      <div className="composer-row">
        <textarea
          rows={3}
          placeholder={!live ? t.composer.placeholder : way === 'manager' ? t.composer.livePlaceholderManager : t.composer.livePlaceholder}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              // 作業中は、止めずに済むほう（マネージャーに伝える・終わったら送る）
              if (!live) submit()
              else if (way === 'manager') now()
              else later()
            }
          }}
        />
        {live ? (
          <div className="composer-buttons">
            {way !== 'none' && (
              <button type="button" className="primary" disabled={!text.trim()} title={t.composer.nowHint[way]} onClick={now}>
                {t.composer.now}
              </button>
            )}
            <button type="button" disabled={!text.trim()} title={t.composer.laterHint} onClick={later}>
              {t.composer.later}
            </button>
            {busy && (
              <button type="button" className="danger" onClick={() => stop(conv.id)}>
                ■ {t.composer.stop}
              </button>
            )}
          </div>
        ) : (
          <div className="composer-buttons">
            <button className="primary" disabled={!!blocker || (!text.trim() && attachments.length === 0)} onClick={submit}>
              {t.composer.send}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
