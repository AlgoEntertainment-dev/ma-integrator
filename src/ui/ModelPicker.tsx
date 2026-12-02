import { useMemo, useState } from 'react'
import { cliKindOf, isGoogleOptInCliKind, isOptInCliKind, type Seat } from '../engine'
import { t } from '../i18n'
import { refreshNow, toggleFavorite, updateSeat, useApp } from '../app/client'
import { filterModels, modelsForPicker } from '../app/selectors'
import { fmtPricePerM } from './format'

/** 一度に並べる件数（多すぎると選びにくいので、検索で絞ってもらう） */
const MAX_ROWS = 60

/**
 * モデルを選ぶ部品：検索、お気に入り（★）、新着の目印つき。
 * 並び順は、「いちばん賢い系列の最新版 → 次に賢い系列の最新版 → … → 1つ前の版 → …」（お気に入りは、いちばん上）
 */
/**
 * CLI・エージェントの席に座らせる前の確かめ（Gemini CLI の規約・設定でオンにする CLI）。
 * やめたら false。席の欄の「定額（CLI）」の選び直しでも使う。
 */
export function confirmCliSeat(next: { providerId: string; modelId: string }, current: { providerId: string; modelId: string }, name: string): boolean {
  if (next.providerId === current.providerId && next.modelId === current.modelId) return true
  const kind = cliKindOf(next)
  if (kind === undefined) return true
  if (isGoogleOptInCliKind(kind) && !window.confirm(t.agents.cli.google.gemini.confirmSeat(name))) return false
  // 設定でオンにする CLI の席（0.6.34 から Kiro CLI だけ）も、注意を出してから座らせる
  if (isOptInCliKind(kind) && !window.confirm(t.agents.cli.optIn.confirmSeat(name))) return false
  return true
}

/** CLI・エージェントの席で、その種類のモデルだけを残す（kind と kind:model） */
export const ofKind = (kind: string) => (id: string): boolean => id === kind || id.startsWith(`${kind}:`)

export function ModelPicker({ convId, seat, kind }: { convId: string; seat: Seat; kind?: string }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const state = useApp((s) => s.models[seat.providerId])
  const favorites = useApp((s) => s.settings.favorites)
  const news = useApp((s) => s.news)
  const models = useApp((s) => s.models)
  // 料金を付けて、並べた一覧（開いているあいだだけ、計算する）
  // 0.6.50：CLI・エージェントの席は、選んだ種類のモデルだけを並べる（種類は「定額（CLI）」の欄で選ぶ）
  const list = useMemo(() => {
    const all = open ? modelsForPicker(seat.providerId, models) : (state?.list ?? [])
    return kind ? all.filter((m) => ofKind(kind)(m.id)) : all
  }, [open, seat.providerId, models, state, kind])
  const current = list.find((m) => m.id === seat.modelId)

  // 0.6.23：Gemini CLI の席（Google のログインのまま動く）は、規約の注意を出してから座らせる。席には、いつも注意を出す。
  // 0.6.30：Antigravity CLI は、今の規約で許されているので、ほかの契約で動く席と同じ（確かめを出さない）
  const geminiKind = (s: { providerId: string; modelId: string }): boolean => {
    const kind = cliKindOf(s)
    return kind !== undefined && isGoogleOptInCliKind(kind)
  }
  const google = geminiKind(seat)
  const choose = (modelId: string): void => {
    const name = list.find((m) => m.id === modelId)?.name ?? modelId
    if (!confirmCliSeat({ providerId: seat.providerId, modelId }, seat, name)) return
    updateSeat(convId, seat.id, { modelId })
    setOpen(false)
    setQuery('')
  }

  const result = filterModels(list, query, favorites, news.items, seat.providerId, MAX_ROWS)
  const typed = query.trim()

  return (
    <div className="model-picker">
      <button
        type="button"
        className="model-current"
        aria-label={t.seats.model}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className={seat.modelId ? '' : 'muted'}>{seat.modelId || t.seats.modelPlaceholder}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {current && current.name !== current.id && <div className={google ? 'small warn-text' : 'small muted'}>{current.name}</div>}
      {google && !current && <div className="small warn-text">{t.agents.cli.google.gemini.title}</div>}
      {open && (
        <div className="model-list" role="listbox" aria-label={t.seats.model}>
          <input
            autoFocus
            type="search"
            aria-label={t.picker.search}
            placeholder={t.picker.search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setOpen(false)
              if (e.key === 'Enter' && result.rows[0]) choose(result.rows[0].model.id)
            }}
          />
          <div className="model-refresh small">
            <button type="button" className="link" title={t.picker.refreshHint} disabled={state?.status === 'loading'} onClick={refreshNow}>
              {state?.status === 'loading' ? t.picker.refreshing : t.picker.refresh}
            </button>
            {state?.status === 'error' && <span className="warn-text"> {t.picker.refreshFailed(state.error ?? '')}</span>}
          </div>
          <div className="model-rows">
            {result.rows.map(({ model, favorite, isNew }) => (
              <div key={model.id} className={`model-row${model.id === seat.modelId ? ' selected' : ''}`}>
                <button
                  type="button"
                  className="icon star"
                  aria-pressed={favorite}
                  aria-label={favorite ? t.picker.unfavorite : t.picker.favorite}
                  title={favorite ? t.picker.unfavorite : t.picker.favorite}
                  onClick={() => toggleFavorite(seat.providerId, model.id)}
                >
                  {favorite ? '★' : '☆'}
                </button>
                <button type="button" className="model-choice" role="option" aria-selected={model.id === seat.modelId} onClick={() => choose(model.id)}>
                  <span className="model-id">
                    {model.id}
                    {isNew && <span className="tag new">{t.picker.newBadge}</span>}
                  </span>
                  <span className="small muted">
                    {model.name !== model.id ? `${model.name}${t.common.slash}` : ''}
                    {t.picker.price(fmtPricePerM(model.promptPrice), fmtPricePerM(model.completionPrice))}
                  </span>
                </button>
              </div>
            ))}
            {result.rows.length === 0 && <div className="small muted pad-s">{t.picker.noMatch}</div>}
            {result.total > result.rows.length && (
              <div className="small muted pad-s">{t.picker.more(result.total - result.rows.length)}</div>
            )}
            {/* 一覧に無いIDも、そのまま使える（一覧をまだ取得できていないとき、出たばかりのモデルを試すとき） */}
            {typed && !list.some((m) => m.id === typed) && (
              <button type="button" className="link pad-s" onClick={() => choose(typed)}>
                {t.picker.useTyped(typed)}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
