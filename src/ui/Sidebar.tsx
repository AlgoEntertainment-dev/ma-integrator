import { useEffect, useState } from 'react'
import { t } from '../i18n'
import { ConnectionButton } from './Connections'
import { TeamButton } from './Team'
import { QuotaMeter } from './Usage'
import {
  newConversation,
  openSettings,
  removeConversation,
  renameConversation,
  selectConversation,
  shelveConversation,
  useApp,
} from '../app/client'
import { convIssue, searchConversations } from '../app/selectors'
import type { Conversation } from '../app/types'
import { convStatus, inboxItems, type ConvStatus } from '../app/convStatus'
import { StatusMark, type StatusTone } from './StatusMark'

/** 0.6.37：会話の一覧の印の形（● 動いている／▲ 答えを待っている／✓ 終わった／■ 失敗した） */
const TONE: Record<ConvStatus, StatusTone> = { working: 'active', asking: 'attention', done: 'done', failed: 'stopped' }

export function Sidebar() {
  const conversations = useApp((s) => s.conversations)
  const currentId = useApp((s) => s.currentId)
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null)
  const [query, setQuery] = useState('')
  // 題名と中身から探す。探していないときは、全部を出す
  const hits = searchConversations(conversations, query)
  // 0.6.37：会話ごとに、最後に見た時刻（この画面を開いてから。開いている会話は、変わるたびに見たことにする）
  const [opened] = useState(() => Date.now())
  const [seen, setSeen] = useState<Record<string, number>>({})
  const current = conversations.find((c) => c.id === currentId)
  useEffect(() => {
    if (currentId) setSeen((s) => ({ ...s, [currentId]: Date.now() }))
  }, [currentId, current?.updatedAt])
  // 開いている会話には「終わった」を付けない（いま見ている）
  const seenAt = (id: string): number => (id === currentId ? Infinity : (seen[id] ?? opened))
  // 0.6.42：全部の会話から、あなたを待っているもの（答え・CI の失敗・止まったもの）を、一覧の上に集める
  const inbox = inboxItems(conversations, (c) => seenAt(c.id))

  const commit = (): void => {
    if (editing) renameConversation(editing.id, editing.title)
    setEditing(null)
  }

  // 0.6.42：1件ぶん（題名・印・Issue の番号・置き場所のボタン・名前を変える・消す）
  const row = (c: Conversation, snippet?: string) => (
    <div key={c.id} className={`conv-item${c.id === currentId ? ' active' : ''}`}>
      {editing?.id === c.id ? (
        <input
          autoFocus
          value={editing.title}
          onChange={(e) => setEditing({ id: c.id, title: e.target.value })}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
            if (e.key === 'Escape') setEditing(null)
          }}
        />
      ) : (
        <>
          <button className="conv-title" onClick={() => selectConversation(c.id)} title={c.title}>
            {(() => {
              const status = convStatus(c, seenAt(c.id))
              return status && <StatusMark tone={TONE[status]} label={t.sidebar.status[status]} compact className="conv-mark" />
            })()}
            {c.title}
            {(() => {
              const issue = convIssue(c)
              return issue && <span className="conv-issue small muted" title={t.sidebar.issue(issue)}>{` #${issue}`}</span>
            })()}
            {snippet && <span className="conv-snippet small muted">{snippet}</span>}
            {c.shelf?.auto && <span className="conv-snippet small muted">{t.sidebar.autoDone[c.shelf.auto]}</span>}
          </button>
          {c.shelf ? (
            <button className="icon" title={t.sidebar.toNormal} aria-label={t.sidebar.toNormal} onClick={() => shelveConversation(c.id, null)}>
              ↩
            </button>
          ) : (
            <>
              <button className="icon" title={t.sidebar.toLater} aria-label={t.sidebar.toLater} onClick={() => shelveConversation(c.id, 'later')}>
                ⏸
              </button>
              <button className="icon" title={t.sidebar.toDone} aria-label={t.sidebar.toDone} onClick={() => shelveConversation(c.id, 'done')}>
                ✓
              </button>
            </>
          )}
          <button
            className="icon"
            title={t.sidebar.rename}
            aria-label={t.sidebar.rename}
            onClick={() => setEditing({ id: c.id, title: c.title })}
          >
            ✎
          </button>
          <button
            className="icon"
            title={t.sidebar.delete}
            aria-label={t.sidebar.delete}
            onClick={() => {
              if (window.confirm(t.sidebar.confirmDelete(c.title))) removeConversation(c.id)
            }}
          >
            🗑
          </button>
        </>
      )}
    </div>
  )
  // 0.6.42：探していないときは、ふだんの一覧・後回し・片づけたに分ける（探しているときは、全部から）
  const searching = query.trim() !== ''
  const normal = searching ? hits : hits.filter((h) => !h.conversation.shelf)
  const later = searching ? [] : conversations.filter((c) => c.shelf?.kind === 'later')
  const done = searching ? [] : conversations.filter((c) => c.shelf?.kind === 'done')

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <strong>{t.appName}</strong>
        <button className="primary" onClick={newConversation}>
          {/* 「＋」を除いた字が真ん中に来るように、「＋」は字の左に、はみ出して置く */}
          <span className="icon-lead" data-icon={'\uFF0B'}>
            {t.sidebar.newChat}
          </span>
        </button>
      </div>
      <input
        type="search"
        className="conv-search"
        aria-label={t.sidebar.search}
        placeholder={t.sidebar.search}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {inbox.length > 0 && (
        <details className="inbox" open>
          <summary>{t.sidebar.inbox(inbox.length)}</summary>
          <ul>
            {inbox.map((item) => (
              <li key={item.conv.id}>
                <button className={`inbox-item${item.conv.id === currentId ? ' active' : ''}`} onClick={() => selectConversation(item.conv.id)} title={item.conv.title}>
                  <StatusMark tone={item.kind === 'asking' ? 'attention' : 'stopped'} label={t.sidebar.status[item.kind]} compact className="conv-mark" />
                  <span className="inbox-title">{item.conv.title}</span>
                  <span className="inbox-reason small muted">{item.reason ? t.sidebar.reason[item.reason] : t.sidebar.reason.failed}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
      <nav className="conv-list" aria-label={t.sidebar.title}>
        {hits.length === 0 && <div className="small muted pad-s">{t.sidebar.noHits}</div>}
        {normal.map(({ conversation: c, snippet }) => row(c, snippet))}
        {later.length > 0 && (
          <details className="conv-shelf">
            <summary className="small muted">{t.sidebar.later(later.length)}</summary>
            {later.map((c) => row(c))}
          </details>
        )}
        {done.length > 0 && (
          <details className="conv-shelf">
            <summary className="small muted">{t.sidebar.done(done.length)}</summary>
            {done.map((c) => row(c))}
          </details>
        )}
      </nav>
      <QuotaMeter />
      <ConnectionButton />
      <TeamButton />
      <button className="settings-button" onClick={() => openSettings(true)}>
        <span className="icon-lead" data-icon="⚙">
          {t.sidebar.settings}
        </span>
      </button>
    </aside>
  )
}
