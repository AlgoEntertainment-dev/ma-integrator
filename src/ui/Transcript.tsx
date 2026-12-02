import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { sumTotals, type Entry } from '../engine'
import { t } from '../i18n'
import { openLink, openSearchSuggestion, redoEntry, rewindHere, startWithSubscription, summarize, undoRewind, useApp } from '../app/client'
import { canRewindAt, undoBlock } from '../app/rewind'
import { canRedo, summarizeSeat } from '../app/selectors'
import { runChanges, runElapsedMs, shortDuration } from '../app/runStats'
import type { Conversation, RunRecord } from '../app/types'
import { AttachmentChips } from './Attachments'
import { EntryErrorNote, ErrorNote } from './ErrorNote'
import { Markdown } from './Markdown'
import { fmtCost, fmtMs, fmtNum } from './format'
import { ManagerRun } from './ManagerView'
import { ErrorBoundary } from './ErrorBoundary'
import { EntryImages } from './Images'
import { ToolRecords } from './Tools'
import { canScroll, isNearBottom, wheelPixels } from './follow'
import { playError, WorkspacePlayBox } from './Play'

/**
 * 「契約だけで始める」：API キーが1つも無く、ログインしてある CLI があるときだけ、始めたばかりの会話に出す。
 * 席の組み方を選ぶと、契約で動く席で、会話の席を組む
 */
function SubscriptionStart({ conv }: { conv: Conversation }) {
  const keys = useApp((s) => s.keys)
  const cli = useApp((s) => s.models.cli?.list)
  const noKeys = !Object.values(keys.ready).some(Boolean)
  if (!noKeys || !cli || cli.length === 0 || conv.seats.some((s) => s.providerId === 'cli')) return null
  return (
    <div className="pad subscription-start">
      <strong>{t.subscription.title}</strong>
      <p className="small muted">{t.subscription.notice}</p>
      <div className="plan-actions">
        <button type="button" className="primary" onClick={() => startWithSubscription(conv.id, 'single')}>
          {t.subscription.single}
        </button>
        <button type="button" onClick={() => startWithSubscription(conv.id, 'team')}>
          {t.subscription.team}
        </button>
      </div>
    </div>
  )
}

/** 中の小さな枠（作業者の返事など）のうち、ホイールの位置にあって、自分でスクロールできるもの */
function innerScroller(target: EventTarget | null, outer: HTMLElement): HTMLElement | null {
  for (let el = target instanceof Element ? target : null; el && el !== outer; el = el.parentElement) {
    if (!(el instanceof HTMLElement) || el.scrollHeight - el.clientHeight <= 1) continue
    if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) return el
  }
  return null
}

/**
 * 0.6.1（D）：長い会話は、新しい実行から RUN_PAGE 件だけを描く。古い実行は、上のボタンで、RUN_PAGE 件ずつ足す
 * （描いた実行も、画面の外にあるあいだは、ブラウザが描くのを省く。styles.css の content-visibility）
 */
export const RUN_PAGE = 8

/** 実行ごとの発言（会話の発言を1回だけ見て、分ける） */
export function entriesByRun(entries: Entry[]): Map<string, Entry[]> {
  const out = new Map<string, Entry[]>()
  for (const e of entries) {
    if (!e.runId) continue
    const list = out.get(e.runId)
    if (list) list.push(e)
    else out.set(e.runId, [e])
  }
  return out
}

export function Transcript({ conv }: { conv: Conversation }) {
  const ref = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState(RUN_PAGE)
  // 古い実行を足したあと、いま見ているところが動かないように、伸びたぶんだけ下げる
  const keep = useRef<{ height: number; top: number } | null>(null)
  const byRun = useMemo(() => entriesByRun(conv.entries), [conv.entries])
  const hidden = Math.max(0, conv.runs.length - shown)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !keep.current) return
    el.scrollTop = keep.current.top + (el.scrollHeight - keep.current.height)
    lastTop.current = el.scrollTop
    keep.current = null
  })
  // 会話を替えたら、新しいほうから数え直す
  useEffect(() => setShown(RUN_PAGE), [conv.id])
  const showOlder = (): void => {
    const el = ref.current
    if (el) keep.current = { height: el.scrollHeight, top: el.scrollTop }
    stick.current = false
    setShown((n) => n + RUN_PAGE)
  }
  // 一番下に合わせ続けるか。上へ戻したら外し、一番下の近くまで来たら、また付ける
  const stick = useRef(true)
  const lastTop = useRef(0)
  const [away, setAway] = useState(false)

  const toBottom = (smooth: boolean): void => {
    const el = ref.current
    if (!el) return
    stick.current = true
    setAway(false)
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    else el.scrollTop = el.scrollHeight
    lastTop.current = el.scrollTop
  }

  // 会話を切り替えたら、一番下から見る
  useEffect(() => {
    toBottom(false)
  }, [conv.id])

  // 新しい内容に合わせて、下へ送る（描き直しのとき）
  useEffect(() => {
    const el = ref.current
    if (el && stick.current) {
      el.scrollTop = el.scrollHeight
      lastTop.current = el.scrollTop
    }
  })

  // 描き直しを伴わずに伸びたとき（画像の読み込み・開いた記録など）も、下へ送る
  useEffect(() => {
    const el = ref.current
    const inner = body.current
    if (!el || !inner || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (stick.current) {
        el.scrollTop = el.scrollHeight
        lastTop.current = el.scrollTop
      } else setAway(!isNearBottom(el))
    })
    observer.observe(inner)
    return () => observer.disconnect()
  }, [])

  // ホイール：中の小さな枠が端まで来たら、続きは会話の欄を動かす。
  // （ブラウザは、一続きのホイールを、最初に動いた枠に結び付けたままにするので、そのままだと、会話の欄が下まで行かない）
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.deltaY === 0) return
      const inner = innerScroller(e.target, el)
      if (inner && canScroll(inner, e.deltaY)) return
      if (e.deltaY < 0 && canScroll(el, -1)) stick.current = false
      if (inner) {
        e.preventDefault()
        el.scrollTop += wheelPixels(e.deltaY, e.deltaMode, el.clientHeight)
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const onScroll = (): void => {
    const el = ref.current
    if (!el) return
    const near = isNearBottom(el)
    // 上へ戻した（自分で送ったのではない）ときだけ、合わせ続けるのをやめる
    if (near) stick.current = true
    else if (el.scrollTop < lastTop.current - 1) stick.current = false
    lastTop.current = el.scrollTop
    setAway(!near && !stick.current)
  }

  return (
    <div className="transcript-wrap">
      <div
        className="transcript"
        ref={ref}
        onScroll={onScroll}
        onKeyDown={(e) => {
          if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) stick.current = false
        }}
      >
        <div ref={body}>
          {conv.runs.length === 0 && <SubscriptionStart conv={conv} />}
          {conv.runs.length === 0 && <p className="muted pad">{t.conversation.empty}</p>}
          {hidden > 0 && (
            <div className="older-runs">
              <button type="button" onClick={showOlder}>
                {t.conversation.showOlder(Math.min(RUN_PAGE, hidden), hidden)}
              </button>
            </div>
          )}
          {foldRuns(conv.runs.slice(hidden), byRun).map((seg) =>
            seg.type === 'fold' ? (
              <RewoundFold key={seg.key} conv={conv} rewindId={seg.rewindId} count={seg.count}>
                {seg.runs.map((run) => renderRun(conv, run, byRun.get(run.id) ?? []))}
              </RewoundFold>
            ) : (
              <Fragment key={seg.run.id}>
                {renderRun(conv, seg.run, seg.live)}
                {seg.rewound.length > 0 && (
                  <RewoundFold conv={conv} rewindId={seg.rewound[0].rewound ?? ''} count={seg.rewound.length}>
                    {seg.rewound.map((e) => (
                      <EntryView key={e.id} entry={e} />
                    ))}
                  </RewoundFold>
                )}
              </Fragment>
            ),
          )}
          <RewindError conv={conv} />
          <WorkspacePlayBox conv={conv} />
          <SummarizeButton conv={conv} />
        </div>
      </div>
      {away && (
        <button type="button" className="to-bottom" title={t.conversation.toBottom} aria-label={t.conversation.toBottom} onClick={() => toBottom(true)}>
          ↓
        </button>
      )}
    </div>
  )
}

function renderRun(conv: Conversation, run: RunRecord, entries: Entry[]): ReactNode {
  return run.mode === 'manager' ? (
    <ErrorBoundary key={run.id} section="manager" convId={conv.id}>
      <ManagerRun conv={conv} run={run} entries={entries} />
    </ErrorBoundary>
  ) : (
    <RunView key={run.id} run={run} entries={entries} />
  )
}

/** 0.6.17：表示のまとまり。全部畳んだ実行は、続くもの（同じ巻き戻し）をまとめて1つの「戻したもの」にする */
type RunSegment = { type: 'fold'; key: string; rewindId: string; count: number; runs: RunRecord[] } | { type: 'run'; run: RunRecord; live: Entry[]; rewound: Entry[] }

export function foldRuns(runs: RunRecord[], byRun: Map<string, Entry[]>): RunSegment[] {
  const out: RunSegment[] = []
  for (const run of runs) {
    const entries = byRun.get(run.id) ?? []
    const rewound = entries.filter((e) => e.rewound)
    if (entries.length > 0 && rewound.length === entries.length) {
      const id = rewound[0].rewound ?? ''
      const last = out[out.length - 1]
      if (last?.type === 'fold' && last.rewindId === id) {
        last.runs.push(run)
        last.count += entries.length
      } else out.push({ type: 'fold', key: `fold-${run.id}`, rewindId: id, count: entries.length, runs: [run] })
      continue
    }
    out.push({ type: 'run', run, live: entries.filter((e) => !e.rewound), rewound })
  }
  return out
}

/** 0.6.17：「戻したもの」の畳み。開くと中身が見られる。いちばん新しい巻き戻しには「戻すのをやめる」 */
function RewoundFold({ conv, rewindId, count, children }: { conv: Conversation; rewindId: string; count: number; children: ReactNode }) {
  const rw = conv.rewinds?.find((r) => r.id === rewindId)
  const block = rw ? undoBlock(conv, rw.id) : 'not_latest'
  return (
    <div className="rewound-fold">
      <div className="rewound-head small">
        <span>{t.rewind.folded(count)}</span>
        {rw && rw.items.length > 0 && <span className="muted">{t.rewind.files(rw.items.length)}</span>}
        {rw?.integrated && rw.integrated.length > 0 && <span className="muted">{t.rewind.integrated}</span>}
        {rw && !rw.undone && block !== 'not_latest' && (
          <button type="button" className="link small" disabled={block === 'after_work'} title={block === 'after_work' ? t.rewind.afterWork : t.rewind.undoHint} onClick={() => undoRewind(conv.id, rw.id)}>
            {t.rewind.undo}
          </button>
        )}
        {block === 'after_work' && rw && !rw.undone && <span className="muted">{t.rewind.afterWork}</span>}
      </div>
      <details>
        <summary className="small muted">{t.rewind.show}</summary>
        <div className="rewound-body">{children}</div>
      </details>
    </div>
  )
}

/** 0.6.17：画面のボタンで巻き戻せなかった理由 */
function RewindError({ conv }: { conv: Conversation }) {
  if (!conv.rewindError) return null
  const reason = conv.rewindError.reason
  return <p className="small error-text pad">{t.rewind.errors[reason] ?? t.rewind.failed(reason)}</p>
}

/** 0.6.17：「ここまで戻す」。この発言のあとを畳み、作業用のコピーのファイルも、この時点に戻す */
function RewindButton({ entry }: { entry: Entry }) {
  const conv = useApp((s) => s.conversations.find((c) => c.id === s.currentId))
  if (!conv || !canRewindAt(conv, entry)) return null
  return (
    <button type="button" className="link small rewind-here" title={t.rewind.hereHint} onClick={() => rewindHere(conv.id, entry.id)}>
      {t.rewind.here}
    </button>
  )
}

/** 並列で答えさせたあとの「まとめる」。頼めるときだけ出す */
function SummarizeButton({ conv }: { conv: Conversation }) {
  const seat = summarizeSeat(conv)
  if (!seat) return null
  return (
    <div className="follow-up">
      <button type="button" title={t.entry.summarizeHint} onClick={() => summarize(conv.id)}>
        {t.entry.summarize(seat.name)}
      </button>
    </div>
  )
}

/** 返事1つだけの「やり直す」。後ろの発言に影響しない場面でだけ出す */
function RedoButton({ entry }: { entry: Entry }) {
  const conv = useApp((s) => s.conversations.find((c) => c.id === s.currentId))
  if (!conv || !canRedo(conv, entry)) return null
  return (
    <button type="button" className="link small" title={t.entry.redoHint} onClick={() => redoEntry(conv.id, entry.id)}>
      {t.entry.redo}
    </button>
  )
}

/** 表示のまとまり。同時に出した発言は横並び、それ以外は1列。 */
type Block = { type: 'side'; key: string; entries: Entry[] } | { type: 'one'; key: string; entry: Entry }

export function toBlocks(replies: Entry[]): Block[] {
  const blocks: Block[] = []
  for (const e of replies) {
    const last = blocks[blocks.length - 1]
    if (e.concurrent && last?.type === 'side' && last.entries[0].stepId === e.stepId) last.entries.push(e)
    else if (e.concurrent) blocks.push({ type: 'side', key: e.id, entries: [e] })
    else blocks.push({ type: 'one', key: e.id, entry: e })
  }
  return blocks
}

function RunView({ run, entries }: { run: RunRecord; entries: Entry[] }) {
  const user = entries.find((e) => e.seatId === null)
  const replies = entries.filter((e) => e.seatId !== null)
  return (
    <section className="run">
      {user && <EntryView entry={user} />}
      <Blocks replies={replies} />
      <RunFooter run={run} entries={replies} />
    </section>
  )
}

export function Blocks({ replies }: { replies: Entry[] }) {
  let round: number | undefined
  return (
    <div className="column">
      {toBlocks(replies).map((b) => {
        const first = b.type === 'side' ? b.entries[0] : b.entry
        const showRound = first.round !== undefined && first.round !== round
        round = first.round ?? round
        return (
          <div key={b.key}>
            {showRound && <div className="round-label small">{t.entry.round(first.round!)}</div>}
            {b.type === 'side' ? (
              <div className="columns">
                {b.entries.map((e) => (
                  <EntryView key={e.id} entry={e} />
                ))}
              </div>
            ) : (
              <EntryView entry={b.entry} />
            )}
          </div>
        )
      })}
    </div>
  )
}

export function RunFooter({ run, entries }: { run: RunRecord; entries: Entry[] }) {
  const totals = sumTotals(entries)
  const notable = run.status !== 'completed'
  // 0.6.36：かかった時間と、変えたファイル（終わった実行だけ）
  const elapsed = runElapsedMs(run)
  const changes = runChanges(run)
  if (!notable && totals.calls === 0 && elapsed === undefined) return null
  return (
    <footer className={`run-footer small ${run.status}`}>
      {(elapsed !== undefined || changes) && (
        <span className="run-stats">
          {elapsed !== undefined && <span title={t.run.elapsedHint}>{t.run.elapsed(shortDuration(elapsed))}</span>}
          {changes && (
            <span className="run-changes" title={t.run.changesHint}>
              {t.run.changes(changes.files, changes.additions, changes.deletions)}
            </span>
          )}
        </span>
      )}
      {notable && (
        <span className="run-status">
          {t.run.status[run.status]}
        </span>
      )}
      {run.error && (
        <span className="budget-block">
          <ErrorNote raw={run.error} />
        </span>
      )}
      {run.budgetScope && <span className="budget-block">{t.team.budgetBlock[run.budgetScope]}</span>}
      {run.budgetBlock?.limit && !run.budgetScope && <span className="budget-block">{t.run.cliLimit[run.budgetBlock.limit](run.budgetBlock.seatName)}</span>}
      {run.budgetBlock && !run.budgetBlock.limit && !run.budgetScope && (
        <span className="budget-block">
          {t.run.budgetBlock(
            run.budgetBlock.seatName,
            fmtCost(run.budgetBlock.maxCostUsd),
            fmtCost(run.budgetBlock.remainingUsd),
          )}
        </span>
      )}
      {totals.calls > 0 && (
        <span className="muted">
          {t.run.totals(
            totals.calls,
            fmtNum(totals.promptTokens),
            fmtNum(totals.completionTokens),
            fmtCost(totals.costUsd, totals.estimatedCalls > 0),
          )}
          {totals.estimatedCalls > 0 && t.run.estimated(totals.estimatedCalls)}
          {totals.unpricedCalls > 0 && t.run.unpriced(totals.unpricedCalls)}
        </span>
      )}
    </footer>
  )
}

/** 0.6.15：言葉で開いた・止めた1行（発言の下）。開いた場所と URL、開けなかったときは理由 */
function OpenNotes({ entry }: { entry: Entry }) {
  if (!entry.openNotes?.length) return null
  const n = t.play.openNote
  const reasonText = (reason?: string): string =>
    reason === 'no_workspace' ? n.noWorkspace : reason === 'nothing' ? n.nothing : reason && n.fileErrors[reason] ? n.fileErrors[reason] : reason ? playError(reason).text : ''
  return (
    <ul className="open-notes small">
      {entry.openNotes.map((note, i) => {
        const where = note.where ?? ''
        const mismatch = note.state === 'mismatch' ? n.mismatch[note.action === 'open' && note.reason === 'consent' ? 'openConsent' : note.action] : undefined
        const text = mismatch
          ? mismatch(where)
          : note.action === 'rewind' && note.state === 'done'
            ? n.rewound(note.count ?? 0, note.files ?? 0)
            : note.action === 'unrewind' && note.state === 'done'
              ? n.unrewound(note.count ?? 0)
              : note.state === 'opened' && note.action === 'terminal'
                ? n.terminal(where)
          : note.state === 'opened'
            ? note.action === 'folder'
              ? n.folder(where)
              : note.action === 'vscode'
                ? n.vscode(where)
                : note.file
                  ? n.file(where)
                  : n.open(where, note.url, note.unmet)
            : note.state === 'consent'
              ? n.consent(where)
              : note.state === 'stopped'
                ? note.reason === 'none'
                  ? n.stoppedNone
                  : note.reason && n.stoppedBy[note.reason]
                    ? n.stoppedBy[note.reason](where)
                    : n.stopped(where)
                : note.state === 'ask'
                  ? n.ask
                  : n.failed(reasonText(note.reason))
        return (
          <li key={i} className={note.state === 'failed' || note.state === 'mismatch' ? 'warning' : 'muted'} role={note.state === 'failed' || note.state === 'mismatch' ? 'alert' : undefined}>
            {note.state === 'failed' || note.state === 'mismatch' ? '⚠' : note.state === 'stopped' ? '■' : '▶'} {text}
          </li>
        )
      })}
    </ul>
  )
}

export function EntryView({ entry }: { entry: Entry }) {
  const isUser = entry.seatId === null
  const kindLabel = t.entry.kind[entry.kind]
  return (
    <article className={`entry ${isUser ? 'user' : 'reply'} ${entry.kind} ${entry.status}${entry.superseded ? ' superseded' : ''}`}>
      <header className="entry-head">
        <strong>{entry.speakerName}</strong>
        {kindLabel && <span className="tag">{kindLabel}</span>}
        {entry.superseded && <span className="tag">{t.entry.superseded}</span>}
        {entry.modelId && <span className="muted small">{entry.modelId}</span>}
      </header>
      <div className="entry-body">
        {/* AI の返事は Markdown として表示する。ユーザーの発言は、打ったとおりに出す */}
        {isUser ? entry.content : <Markdown text={entry.content} />}
        {entry.status === 'streaming' && (
          <span className="cursor" aria-label={t.entry.streaming}>
            ▍
          </span>
        )}
      </div>
      <ToolRecords entry={entry} />
      <OpenNotes entry={entry} />
      <EntryImages entry={entry} />
      {entry.attachments && <AttachmentChips items={entry.attachments} />}
      {entry.status === 'aborted' && <div className="muted small">{t.entry.aborted}</div>}
      {entry.truncated && <div className="warning small">{entry.outputCap ? t.entry.truncatedByBudget(fmtNum(entry.outputCap)) : t.entry.truncated}</div>}
      {entry.retries !== undefined && entry.retries > 0 && <div className="small muted">{t.entry.retried(entry.retries)}</div>}
      {!!entry.emptyNudges && <div className="small muted">{t.entry.emptyNudged(entry.emptyNudges)}</div>}
      {!!entry.claimNudges && <div className="small muted">{t.entry.claimNudged}</div>}
      {entry.retryNotes && entry.retryNotes.length > 0 && (
        <details className="small muted">
          <summary>{t.entry.retryNotes}</summary>
          {entry.retryNotes.map((note, i) => (
            <div key={i} className="pre">
              {note}
            </div>
          ))}
        </details>
      )}
      {entry.wastedCostUsd !== undefined && <div className="small muted">{t.entry.wasted(fmtCost(entry.wastedCostUsd, true))}</div>}
      <Sources entry={entry} />
      {entry.status === 'error' && <EntryErrorNote entry={entry} />}
      {!isUser && entry.status !== 'streaming' && <EntryStats entry={entry} />}
      {!isUser && <RedoButton entry={entry} />}
      <RewindButton entry={entry} />
    </article>
  )
}

function EntryStats({ entry }: { entry: Entry }) {
  // 失敗でも、料金がかかった呼び出し（空の返事など）は、トークン数と料金を出す
  if (entry.status !== 'done' && !entry.usage && entry.costUsd === undefined) return <div className="entry-stats small muted">{fmtMs(entry.latencyMs)}</div>
  const searched = entry.searchCount !== undefined || entry.searchCostUsd !== undefined || entry.searchUnpriced
  return (
    <div className="entry-stats small muted">
      {t.entry.stats(
        entry.usage ? fmtNum(entry.usage.promptTokens) : '—',
        entry.usage ? fmtNum(entry.usage.completionTokens) : '—',
        entry.subscription ? t.entry.planQuota : fmtCost(entry.costUsd, entry.costEstimated),
        fmtMs(entry.latencyMs),
      )}
      {!!entry.usage?.cacheReadTokens && <span>{t.common.slash}{t.entry.cached(fmtNum(entry.usage.cacheReadTokens))}</span>}
      {entry.agentUsage?.subscription && <span>{t.common.slash}{t.entry.subscription}</span>}
      {entry.limitWarning && <span className="warn">{t.common.slash}{t.entry.limitWarning(t.agents.limit.kinds[entry.limitWarning.type] ?? t.agents.limit.unknown, entry.limitWarning.utilization)}</span>}
      {searched && (
        <span>
          {t.common.slash}
          {entry.searchCount !== undefined ? `${t.search.count(entry.searchCount)}${t.common.dot}` : ''}
          {entry.searchUnpriced ? t.search.costUnknown : entry.searchCostUsd !== undefined ? t.search.cost(fmtCost(entry.searchCostUsd)) : t.search.priceIncluded}
        </span>
      )}
    </div>
  )
}

/**
 * Google の Web 検索の「検索の候補」。Google の規約で、検索を使った返事には、返ってきたとおりの見た目で、並べて出すことになっている。
 * 受け取るのは HTML と CSS なので、アプリの画面には入れず、スクリプトを動かせない枠（sandbox 付きの iframe）の中にだけ出す。
 * 枠の中のリンクは、こちらで受けて、Google の検索の宛先だけを、既定のブラウザで開く（規約どおり、確かめの画面は、はさまない）。
 */
export function SearchSuggestions({ html }: { html: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(44)
  const doc = useMemo(
    () => `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}</style></head><body>${html}</body></html>`,
    [html],
  )
  const onLoad = (): void => {
    const inner = frame.current?.contentDocument
    if (!inner) return
    setHeight(Math.min(400, Math.max(24, inner.documentElement.scrollHeight)))
    inner.addEventListener('click', (event) => {
      const target = event.target as Element | null
      const link = target?.closest?.('a[href]')
      if (!link) return
      event.preventDefault()
      openSearchSuggestion(link.getAttribute('href') ?? '')
    })
  }
  // allow-same-origin：こちらから、高さを測り、リンクを受けるため。allow-scripts は付けないので、枠の中のスクリプトは動かない
  return <iframe ref={frame} className="search-suggestions" title={t.search.suggestions} sandbox="allow-same-origin" srcDoc={doc} style={{ height }} onLoad={onLoad} />
}

/** Web 検索の出典（タイトルと宛先）。押すと、宛先を確かめてから、既定のブラウザで開く */
function Sources({ entry }: { entry: Entry }) {
  // Google の検索に基づく答えには、いつの検索かの印を付ける（ISSUES 148）
  const dated = entry.searchNotKept ? <div className="sources small muted grounded-date">{t.search.groundedOn(new Date(entry.createdAt).toLocaleDateString())}</div> : null
  // Google の検索を使った答えを、開き直したとき：候補と出典は、規約で残せないので、その旨だけを出す
  if (entry.searchNotKept && !entry.sources?.length && !entry.searchQueries?.length && !entry.searchSuggestions)
    return (
      <>
        {dated}
        <div className="sources small muted">{t.search.notKept}</div>
      </>
    )
  if (!entry.sources?.length && !entry.searchQueries?.length && !entry.searchSuggestions) return null
  const host = (url: string): string => {
    try {
      return new URL(url).host
    } catch {
      return url
    }
  }
  return (
    <div className="sources small">
      {dated}
      {entry.sources && entry.sources.length > 0 && (
        <>
          <strong>{t.search.sources}</strong>
          <ol>
            {entry.sources.map((s) => (
              <li key={s.url}>
                <button type="button" className="link md-link" title={s.url} onClick={() => openLink(s.url)}>
                  {s.title || host(s.url)}
                </button>{' '}
                <span className="muted">{host(s.url)}</span>
              </li>
            ))}
          </ol>
        </>
      )}
      {entry.searchSuggestions && <SearchSuggestions html={entry.searchSuggestions} />}
      {/* 「検索の候補」を出しているときは、同じ中身（検索に使った言葉）を、文字では重ねて出さない */}
      {!entry.searchSuggestions && entry.searchQueries && entry.searchQueries.length > 0 && (
        <div className="muted">
          {t.search.queries}{t.common.colon}{entry.searchQueries.join(t.common.slash)}
        </div>
      )}
    </div>
  )
}
