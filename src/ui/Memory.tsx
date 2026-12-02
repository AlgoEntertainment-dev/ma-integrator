import { useState } from 'react'
import { t } from '../i18n'
import {
  addMemoryItem,
  canOpenMemoryFolder,
  clearMemory,
  dropMemoryFrom,
  editMemoryItem,
  openMemory,
  openMemoryFolder,
  reloadMemory,
  removeMemoryItem,
  updateSettings,
  useApp,
  useMemoryIn,
} from '../app/client'
import { workspaceScopeOf } from '../app/memory'
import type { Conversation } from '../app/types'
import { GLOBAL_SCOPE, looksSecret, tidy, type MemoryItem, type MemoryScope } from '../memory/memory'

// 記憶の画面の部品：会話の上のバーの「記憶」、記憶の一覧の画面、設定。

const total = (memory: MemoryScope[] | undefined): number => (memory ?? []).reduce((n, scope) => n + scope.items.length, 0)

/** 会話の上のバーの印。この会話に添えている記憶の数。記憶が使えない環境（サーバー版）では、出さない */
export function MemoryChip({ conv, open, onToggle }: { conv: Conversation; open: boolean; onToggle: () => void }) {
  const memory = useApp((s) => s.memory)
  if (!memory) return null
  return (
    <button type="button" className={`chip memory-chip${open ? ' open' : ''}${conv.memoryOff ? ' off' : ''}`} title={t.memory.bar.hint} aria-expanded={open} onClick={onToggle}>
      {conv.memoryOff ? t.memory.bar.off : t.memory.bar.chip(conv.memory?.length ?? 0)}
    </button>
  )
}

/** バーの下に開く：この会話で記憶を使うか、どの記憶を添えているか */
export function MemoryPanel({ conv }: { conv: Conversation }) {
  const memory = useApp((s) => s.memory)
  if (!memory) return null
  const ws = workspaceScopeOf(conv)
  return (
    <div className="memory-panel">
      <label className="auto-latest" title={t.memory.bar.useHint}>
        <input type="checkbox" checked={!conv.memoryOff} onChange={(e) => useMemoryIn(conv.id, e.target.checked)} />
        {t.memory.bar.use}
      </label>
      {!conv.memoryOff && (
        <>
          <div className="small muted">{conv.memory?.length ? t.memory.bar.usedHint : total(memory) > 0 ? t.memory.bar.none : t.memory.bar.noneYet}</div>
          {!!conv.memory?.length && (
            <ul className="memory-used">
              {conv.memory.map((m) => (
                <li key={m.id}>
                  <span className="tag">{m.scope === GLOBAL_SCOPE ? t.memory.bar.scope.global : t.memory.bar.scope.workspace}</span>
                  <span className="memory-text">{m.text}</span>
                  <button type="button" className="icon" title={t.memory.bar.drop} aria-label={t.memory.bar.drop} onClick={() => dropMemoryFrom(conv.id, m.id)}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <div className="small">
        <button type="button" className="link" onClick={() => openMemory(true)}>
          {t.memory.openList}
        </button>
        {ws && <span className="muted">{t.common.paren(`${t.memory.thisWorkspace}${t.common.colon}${ws.label}`)}</span>}
      </div>
    </div>
  )
}

/** 設定の画面の中：候補を出すかどうかと、一覧への入口 */
export function MemorySettings() {
  const memory = useApp((s) => s.memory)
  const settings = useApp((s) => s.settings)
  if (!memory) return null
  return (
    <>
      <h3>{t.memory.title}</h3>
      <p className="small muted">{t.memory.intro}</p>
      <label className="key-row">
        <span className="auto-latest">
          <input type="checkbox" checked={settings.memorySuggest !== false} onChange={(e) => updateSettings({ memorySuggest: e.target.checked })} />
          {t.memory.suggest}
        </span>
        <span className="small muted">{t.memory.suggestHint}</span>
      </label>
      <div className="key-row">
        <span className="small muted">{t.memory.settingsHint(total(memory))}</span>
        <span>
          <button type="button" onClick={() => openMemory(true)}>
            {t.memory.openList}
          </button>
        </span>
      </div>
    </>
  )
}

/** 入力した文に、覚えられない理由があれば、その文 */
function problemOf(text: string, items: MemoryItem[], selfId?: string): string | null {
  const clean = tidy(text)
  if (!clean) return null
  if (looksSecret(clean)) return t.memory.secret
  if (items.some((i) => i.text === clean && i.id !== selfId)) return t.memory.duplicate
  return null
}

function ItemRow({ scope, item, items }: { scope: string; item: MemoryItem; items: MemoryItem[] }) {
  const [draft, setDraft] = useState<string | null>(null)
  const problem = draft === null ? null : problemOf(draft, items, item.id)
  if (draft === null) {
    return (
      <li className="memory-item">
        <span className="memory-text">{item.text}</span>
        {item.date && <span className="small muted">{item.date}</span>}
        <button type="button" className="link small" onClick={() => setDraft(item.text)}>
          {t.memory.edit}
        </button>
        <button type="button" className="link small" onClick={() => removeMemoryItem(scope, item.id)}>
          {t.memory.remove}
        </button>
      </li>
    )
  }
  const save = (): void => {
    if (!tidy(draft) || problem) return
    editMemoryItem(scope, item.id, draft)
    setDraft(null)
  }
  return (
    <li className="memory-item editing">
      <input
        type="text"
        value={draft}
        autoFocus
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) save()
          if (e.key === 'Escape') setDraft(null)
        }}
      />
      <button type="button" className="primary" disabled={!tidy(draft) || !!problem} onClick={save}>
        {t.memory.save}
      </button>
      <button type="button" onClick={() => setDraft(null)}>
        {t.memory.cancel}
      </button>
      {problem && <span className="error-text small">{problem}</span>}
    </li>
  )
}

function ScopeSection({ scope, convId }: { scope: MemoryScope; convId?: string }) {
  const [draft, setDraft] = useState('')
  const isGlobal = scope.key === GLOBAL_SCOPE
  const name = isGlobal ? t.memory.global : t.memory.workspace(scope.label)
  const problem = problemOf(draft, scope.items)
  const add = (): void => {
    if (!tidy(draft) || problem) return
    addMemoryItem(scope.key, draft, convId)
    setDraft('')
  }
  return (
    <section className="memory-scope">
      <h3>
        {name} <span className="small muted">{t.memory.count(scope.items.length)}</span>
      </h3>
      <div className="small muted">{isGlobal ? t.memory.globalHint : t.memory.workspaceHint}</div>
      {scope.items.length === 0 ? (
        <div className="small muted">{t.memory.empty}</div>
      ) : (
        <ul className="memory-list">
          {scope.items.map((item) => (
            <ItemRow key={item.id} scope={scope.key} item={item} items={scope.items} />
          ))}
        </ul>
      )}
      <div className="memory-add">
        <input
          type="text"
          value={draft}
          placeholder={t.memory.addPlaceholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) add()
          }}
        />
        <button type="button" disabled={!tidy(draft) || !!problem} onClick={add}>
          {t.memory.add}
        </button>
        {scope.items.length > 0 && (
          <button
            type="button"
            className="link small"
            onClick={() => {
              if (window.confirm(t.memory.confirmClear(name))) clearMemory(scope.key)
            }}
          >
            {t.memory.clear}
          </button>
        )}
      </div>
      {problem && <div className="error-text small">{problem}</div>}
    </section>
  )
}

/** 記憶の一覧の画面：見る・直す・消す・全部消す */
export function MemoryDialog() {
  const memory = useApp((s) => s.memory) ?? []
  const conv = useApp((s) => s.conversations.find((c) => c.id === s.currentId))
  // いま開いている会話の作業場所は、まだ記憶が無くても、足せるように出す
  const ws = conv ? workspaceScopeOf(conv) : null
  const scopes: MemoryScope[] = [
    memory.find((m) => m.key === GLOBAL_SCOPE) ?? { key: GLOBAL_SCOPE, label: '', items: [] },
    ...(ws && !memory.some((m) => m.key === ws.key) ? [{ key: ws.key, label: ws.label, items: [] }] : []),
    ...memory.filter((m) => m.key !== GLOBAL_SCOPE),
  ]
  return (
    <div className="overlay" onClick={() => openMemory(false)}>
      <div className="dialog memory-dialog" role="dialog" aria-modal="true" aria-label={t.memory.title} onClick={(e) => e.stopPropagation()}>
        <h2>{t.memory.title}</h2>
        <p className="small muted">{t.memory.intro}</p>
        {scopes.map((scope) => (
          <ScopeSection key={scope.key} scope={scope} convId={ws?.key === scope.key ? conv?.id : undefined} />
        ))}
        <div className="memory-foot">
          {canOpenMemoryFolder() && (
            <button type="button" title={t.memory.openFolderHint} onClick={() => openMemoryFolder()}>
              {t.memory.openFolder}
            </button>
          )}
          <button type="button" title={t.memory.reloadHint} onClick={() => reloadMemory()}>
            {t.memory.reload}
          </button>
          {total(memory) > 0 && (
            <button
              type="button"
              className="danger"
              onClick={() => {
                if (window.confirm(t.memory.confirmClearAll)) clearMemory()
              }}
            >
              {t.memory.clearAll}
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="primary" onClick={() => openMemory(false)}>
            {t.common.close}
          </button>
        </div>
        {canOpenMemoryFolder() && <p className="small muted">{t.memory.openFolderHint}</p>}
      </div>
    </div>
  )
}
