import { useState } from 'react'
import { exportFileName, toMarkdown, type ExportLabels } from '../engine'
import { localLabel, t } from '../i18n'
import { dismissNews, saveFile, useApp } from '../app/client'
import { composerText, setComposerText } from '../app/composerText'
import { groupNews, unseenNews } from '../app/selectors'
import type { Conversation } from '../app/types'
import { PROVIDER_META } from '../providers'
import { compareAvailable, confirmCompare } from './Compare'
import { DocsButton } from './Docs'
import { TerminalButton } from './Terminal'
import { UsageButton } from './Usage'
import { Popover } from './Popover'
import { setSplitView, useSplitView } from '../app/layout'
import { ScheduleButton } from './Schedule'
import { Icon } from './icons'

// 0.6.2（A・B）：会話の上の帯。題名・新着の札・会話の合計（金額だけ。押すと内訳）・文書と表・「…」のメニュー（Markdown・効果を測る）

const exportLabels = (): ExportLabels => ({
  user: t.userName,
  kinds: t.entry.kind,
  round: t.export.round,
  task: t.export.task,
  aborted: t.export.aborted,
  error: t.export.error,
})

export function ConvHeader({ conv }: { conv: Conversation }) {
  return (
    <header className="conv-header">
      <h1>{conv.title}</h1>
      <NewsBadge />
      {/* 0.6.50：右の操作は、1つの枠にまとめ、同じ形のボタン（印＋名前）にそろえる */}
      <span className="conv-header-end hdr-tools">
        {/* 0.6.17：押すと、使った量と費用の画面（この会話・契約の枠・費用の内訳） */}
        <UsageButton conv={conv} />
        <TerminalButton conv={conv} className="hdr-btn" />
        <SplitToggle />
        <ScheduleButton conv={conv} />
        <DocsButton conv={conv} />
        <ConvMenu conv={conv} />
      </span>
    </header>
  )
}

/** 新しく一覧に加わったモデル：題名の横の小さな札。押すと一覧（同じモデルは1行にまとめ、接続先を並べる） */
function NewsBadge() {
  const news = useApp((s) => s.news)
  const groups = groupNews(unseenNews(news))
  if (groups.length === 0) return null
  const via = (v: { providerId: string; batch: boolean }): string => {
    const label = localLabel(PROVIDER_META.find((p) => p.id === v.providerId)?.label ?? v.providerId)
    return v.batch ? t.news.batch(label) : label
  }
  return (
    <Popover label={t.news.badge(groups.length)} title={t.news.title(groups.length)} buttonClass="news-badge" align="start">
      {(close) => (
        <div className="news-list">
          <strong className="small">{t.news.title(groups.length)}</strong>
          <ul>
            {groups.map((g) => (
              <li key={g.key}>
                <span>{g.name}</span> <span className="small muted">{g.via.map(via).join(t.common.listSep)}</span>
              </li>
            ))}
          </ul>
          <div className="plan-actions">
            <button
              type="button"
              onClick={() => {
                dismissNews()
                close()
              }}
            >
              {t.news.dismiss}
            </button>
          </div>
        </div>
      )}
    </Popover>
  )
}

/** 「…」：あまり使わない操作（Markdown をコピー・保存、効果を測る） */
function ConvMenu({ conv }: { conv: Conversation }) {
  const [note, setNote] = useState('')
  const flash = (text: string, ms: number): void => {
    setNote(text)
    setTimeout(() => setNote(''), ms)
  }
  const markdown = (): string => toMarkdown(conv.title, conv.entries, exportLabels())
  const empty = conv.entries.length === 0
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(markdown())
      flash(t.export.copied, 2000)
    } catch {
      flash(t.export.copyFailed, 2000)
    }
  }
  const save = (): void => {
    void saveFile(exportFileName(conv.title), markdown(), 'text/markdown;charset=utf-8').then(
      (path) => {
        if (path !== null) flash(path ? t.export.saved(path) : t.export.savedDownload, 4000)
      },
      () => flash(t.export.saveFailed, 4000),
    )
  }
  const measure = compareAvailable(conv)
  return (
    <span className="export">
      <span className="small muted" role="status">
        {note}
      </span>
      <Popover label={<Icon name="more" />} title={t.conversation.menu} buttonClass="hdr-btn hdr-more">
        {(close) => (
          <div className="menu" role="menu">
            <button type="button" role="menuitem" disabled={empty} onClick={() => (close(), void copy())}>
              {t.export.copy}
            </button>
            <button type="button" role="menuitem" disabled={empty} onClick={() => (close(), save())}>
              {t.export.save}
            </button>
            {measure && (
              <>
                <hr />
                <button
                  type="button"
                  role="menuitem"
                  title={t.compare.hint}
                  onClick={() => {
                    close()
                    const text = composerText(conv.id)
                    if (!text.trim()) return flash(t.compare.needText, 4000)
                    if (confirmCompare(conv, text)) setComposerText(conv.id, '')
                  }}
                >
                  {t.compare.menuItem}
                </button>
              </>
            )}
          </div>
        )}
      </Popover>
    </span>
  )
}

/** 0.6.24：横に並べる・やめる（この画面だけ） */
function SplitToggle() {
  const split = useSplitView()
  return (
    <button type="button" className={`hdr-btn split-toggle${split ? ' on' : ''}`} title={t.layout.onHint} aria-pressed={split} onClick={() => setSplitView(!split)}>
      <Icon name="split" />
      {split ? t.layout.off : t.layout.on}
    </button>
  )
}
