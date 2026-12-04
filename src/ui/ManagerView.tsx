import { useState } from 'react'
import { criteriaOf, isAgentSeat, isRunOpen, managerSetup, MAX_PLAY_CHECKS, MAX_TASK_IMAGES, MAX_TASK_MEDIA, MEDIA_NEEDS, prompts, userAttachments, type Entry, type Finishing, type Plan, type PlanError, type PlanTask, type Seat, type TaskState } from '../engine'
import { t } from '../i18n'
import { PHASES, accessRows, agentsMeantAsReviewers, browserAgentsFor, browserEstimates, criteriaRows, imageEstimates, mediaEstimates, needRows, nowDoing, toggleRevoked, phaseOf, planGraph, rejectionsOf, runSummary, timelineOf, type Doing, type SeatPart, type TimelineItem } from '../app/managerView'
import { readableLog } from '../app/workLog'
import { fmtCost } from './format'
import { DraftArea } from './DraftText'
import { approvePlan, canPlay, cancelPlan, decideCheckpoint, decideTask, editPlan, regeneratePlan, reviewLater, stop, useApp, usePlayCheckIn } from '../app/client'
import { planProblem } from '../app/selectors'
import { unlimitedItems } from '../app/limits'
import { isUnlimited, LIMITS } from '../engine'
import type { Conversation, RunRecord } from '../app/types'
import { cardError } from './format'
import { AgentTaskPanel, AutoIntegrateToggle, IntegrationPanel, InterruptedBanner, RecoveryBox, UnknownCostNote } from './Agents'
import { CompareBadge, ComparePanel } from './Compare'
import { EntryView, RunFooter } from './Transcript'
import { PlayBox } from './Play'
import { RunTalk } from './SeatTabs'
import { SecretsApprovalNote } from './EnvSecrets'
import { openableByChat, showPlayBox } from '../app/play'
import { INTEGRATION_KEY } from '../engine'
import { isBrowserNeed, web3dTask } from '../engine/team'
import { StatusMark, taskTone } from './StatusMark'

/** 0.6.14：承認の画面に、無制限になっている上限を出す（差し戻しが無制限なら、見込みの数え方も） */
function UnlimitedNote({ conv }: { conv: Conversation }) {
  const settings = useApp((s) => s.settings)
  const items = unlimitedItems(conv, settings)
  if (items.length === 0) return null
  return (
    <>
      <p className="warning small">{t.limits.approvalUnlimited(items.map((i) => t.limits.items[i]).join(t.common.comma))}</p>
      {isUnlimited(conv.mode.maxRejects) && <p className="muted small">{t.limits.approvalRejectsEstimate(LIMITS.defaultRejects)}</p>}
    </>
  )
}

export function planErrorLabel(e: PlanError): string {
  const msg = t.plan.errors[e.code]
  return typeof msg === 'function' ? msg(e.detail) : msg
}

/** マネージャー型の実行：計画（承認待ち）→ 作業ボード → 最終報告 */
export function ManagerRun({ conv, run, entries }: { conv: Conversation; run: RunRecord; entries: Entry[] }) {
  const user = entries.find((e) => e.seatId === null)
  const replies = entries.filter((e) => e.seatId !== null)
  const report = replies.filter((e) => e.kind === 'report')
  const log = replies.filter((e) => e.kind === 'plan' || e.kind === 'review')
  const planning = run.status === 'running' && !run.plan

  return (
    <section className="run manager-run">
      <CompareBadge run={run} />
      {user && <EntryView entry={user} />}
      {/* 指揮の流れ：いま、どの段階か。だれが、何をしているか */}
      <Conductor conv={conv} run={run} entries={replies} />
      {planning && <p className="muted">{t.plan.making}</p>}
      {run.planError && <p className="error-text">{t.plan.failed(planErrorLabel(run.planError))}</p>}
      {run.status === 'awaiting_approval' && run.plan && <PlanEditor conv={conv} run={run} plan={run.plan} />}
      {run.plan && run.board && (
        <Board
          conv={conv}
          run={run}
          convId={conv.id}
          deciding={run.status === 'awaiting_decision'}
          plan={run.plan}
          board={run.board}
          seats={conv.seats}
          entries={replies.filter((e) => e.kind === 'task')}
          reviews={replies.filter((e) => e.kind === 'review')}
        />
      )}
      {/* 0.6.0（A）：途中のやりとり（人とマネージャー・席への話しかけ）と、マネージャーが出した書き直しの承認 */}
      <RunTalk conv={conv} run={run} entries={entries} />
      {/* 仕上げ：全部の作業を合わせた結果での、全体の条件の ✓✗ と根拠 */}
      {run.finishing && <FinishingPanel finishing={run.finishing} plan={run.plan} />}
      {/* 最終報告の頭に、短いまとめ（数は、アプリが数えたもの） */}
      {report.length > 0 && run.plan && run.board && <SummaryBar plan={run.plan} board={run.board} />}
      {report.map((e) => (
        <EntryView key={e.id} entry={e} />
      ))}
      {/* 0.5.5：最終報告に、動かして確かめたときの画面の写しを添える（作業ごと） */}
      {report.length > 0 && run.plan && run.board && <PlayShotsReport plan={run.plan} board={run.board} />}
      {/* 開いたもの：全部を合わせたもの（マネージャー型は仕上げで合わせたもの・並列は、その場で合わせる）。0.6.16：開くボタンは無い（チャットで頼む） */}
      {showPlayBox(run, INTEGRATION_KEY) && <PlayBox conv={conv} run={run} taskKey={INTEGRATION_KEY} />}
      {canPlay() && openableByChat(run) && <div className="small muted open-hint">💬 {t.play.chatHint}</div>}
      {/* 0.6.13：その会話で、合格したら自動で取り込むか（実行が終わる前に、変えられる） */}
      {isRunOpen(run.status) && conv.seats.some(isAgentSeat) && !run.compare && !run.bench && <AutoIntegrateToggle conv={conv} />}
      <IntegrationPanel conv={conv} run={run} />
      {log.length > 0 && <WorkLog log={log} planning={planning} />}
      <RunFooter run={run} entries={replies} />
      <ComparePanel conv={conv} run={run} />
    </section>
  )
}

/**
 * マネージャーの作業記録（たたんである）。0.6.1（D）：開いたときだけ、中身を描く（長い記録で、画面が重くならないように）
 */
function WorkLog({ log, planning }: { log: Entry[]; planning: boolean }) {
  const [chosen, setChosen] = useState<boolean | null>(null)
  const open = chosen ?? planning
  return (
    <details className="work-log" open={open} onToggle={(e) => setChosen(e.currentTarget.open)}>
      <summary className="small muted">{t.board.workLog(log.length)}</summary>
      {open && (
        <div className="column">
          {/* 0.6.63：AI が JSON で返した計画・判定は、読める形にして出す（形が分からないときは、元のまま） */}
          {log.map((e) => {
            const readable = e.status === 'done' ? readableLog(e.content) : undefined
            return <EntryView key={e.id} entry={readable ? { ...e, content: readable } : e} />
          })}
        </div>
      )}
    </details>
  )
}

function PlanEditor({ conv, run, plan }: { conv: Conversation; run: RunRecord; plan: Plan }) {
  const workers = managerSetup(conv.mode, conv.seats)?.workers ?? []
  const problem = planProblem(conv, plan)
  // ユーザーの添付。どの作業者に渡すかは、マネージャーが計画に書く（ここで直せる）
  const attachments = userAttachments(conv.entries)
  // 名刺（plan.cards）は、計画を作ったときのものを、そのまま残す
  const setTasks = (tasks: PlanTask[]): void => editPlan(conv.id, { ...plan, tasks })
  const estimates = imageEstimates(plan)
  const paid = estimates.reduce((sum, e) => sum + (e.billing === 'key' && e.usd !== undefined ? e.usd : 0), 0)
  const mediaUsd = mediaEstimates(plan).reduce((sum, e) => sum + (e.billing === 'approval' ? (e.usd ?? 0) : 0), 0)
  // 0.6.9（A）：作業者がアプリのキーで作る、曲・3D・動画（計画の承認が、この額の承認）
  const mediaKeyUsd = mediaEstimates(plan).reduce((sum, e) => sum + (e.billing === 'key' ? (e.usd ?? 0) : 0), 0)
  const patch = (index: number, p: Partial<PlanTask>): void =>
    setTasks(plan.tasks.map((task, i) => (i === index ? { ...task, ...p } : task)))

  const addTask = (): void => {
    let n = plan.tasks.length + 1
    while (plan.tasks.some((task) => task.id === `t${n}`)) n++
    // 新しい「並列」では、完成の条件は、あとで「マネージャーに任せる」ときにだけ使う（最初から、決まった文を入れておく）
    setTasks([...plan.tasks, { id: `t${n}`, seatId: workers[0]?.id ?? '', instruction: '', doneCriteria: run.direct ? prompts.SOLO_DONE_CRITERIA : '', dependsOn: [] }])
  }
  const removeTask = (id: string): void =>
    setTasks(
      plan.tasks.filter((task) => task.id !== id).map((task) => ({ ...task, dependsOn: task.dependsOn.filter((d) => d !== id) })),
    )

  return (
    <div className="plan">
      <h3>{run.direct ? t.plan.directTitle : t.plan.title}</h3>
      {run.direct && <p className="small muted">{t.plan.directHint}</p>}
      {/* 計画の図（どの作業が、どの作業のあとか） */}
      <PlanGraphView plan={plan} board={[]} seats={conv.seats} />
      {!run.direct && plan.tasks.some((task) => (task.playChecks ?? []).length > 0) && (
        <div className="small notice">
          {/* 0.5.6：会話の設定で、動かして確かめるを切れる（急ぐとき。既定はする） */}
          <label>
            <input type="checkbox" checked={!conv.playCheckOff} onChange={(e) => usePlayCheckIn(conv.id, e.target.checked)} /> 🖥 {t.plan.playCheckUse}
          </label>
          <div>{conv.playCheckOff ? t.plan.playCheckOffNotice : t.plan.playCheckNotice}</div>
          {/* 確認する席の名刺：どの会社のどのモデルで、動かして確かめられるか */}
          {!conv.playCheckOff && plan.checkers && plan.checkers.length > 0 && (
            <ul className="checkers">
              {plan.checkers.map((c) => (
                <li key={`${c.role}:${c.seatId}`}>
                  {c.playCheck ? '✓' : '✗'} {c.role === 'manager' ? t.plan.checkerManager : t.plan.checkerReviewer}{t.common.quote(c.name)} {c.vendor}{t.common.slash}{c.model}{t.common.colon}
                  {c.playCheck ? t.plan.checkerCan : t.plan.checkerCannot}
                  {c.playCheck && c.lightModel && <span className="warn"> ⚠ {t.plan.checkerLight}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {!run.direct && <OverallEditor plan={plan} onChange={(overallCriteria) => editPlan(conv.id, { ...plan, ...(overallCriteria.length > 0 ? { overallCriteria } : { overallCriteria: undefined }) })} />}
      {plan.tasks.map((task, i) => (
        <div key={task.id} className="plan-task">
          <div className="plan-task-head">
            <strong>
              {t.plan.task} {task.id}
            </strong>
            <label>
              {t.plan.seat}
              <select value={task.seatId} onChange={(e) => patch(i, { seatId: e.target.value })}>
                {workers.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
            <button className="icon" title={t.plan.removeTask} aria-label={t.plan.removeTask} onClick={() => removeTask(task.id)}>
              ✕
            </button>
          </div>
          {/* 選んだ席の名刺（会社・モデル・使える機能・画像のお金の出どころ） */}
          {run.direct && <SeatCardLine plan={plan} seatId={task.seatId} />}
          <label className="stack">
            <span className="small muted">{t.plan.instruction}</span>
            <DraftArea rows={3} value={task.instruction} onCommit={(instruction) => patch(i, { instruction })} />
          </label>
          <label className="stack">
            <span className="small muted">
              {t.plan.doneCriteria}{t.common.paren(t.plan.doneCriteriaHint)}
            </span>
            <DraftArea rows={4} value={task.doneCriteria} onCommit={(doneCriteria) => patch(i, { doneCriteria })} />
          </label>
          {/* 0.5.5：動かして確かめること（確認で、ブラウザで開いて確かめる。人が直せる。空にすると、動かして確かめない） */}
          {!run.direct && task.playChecks && task.playChecks.length > 0 && (
            <label className="stack">
              <span className="small muted">{t.plan.playChecks}</span>
              <DraftArea
                rows={3}
                value={task.playChecks.join('\n')}
                onCommit={(text) => {
                  const lines = criteriaOf(text).slice(0, MAX_PLAY_CHECKS)
                  patch(i, { playChecks: lines.length > 0 ? lines : undefined })
                }}
              />
            </label>
          )}
          <div className="deps small">
            <span className="muted">{t.plan.dependsOn}{t.common.colon}</span>
            {plan.tasks.length === 1 && t.plan.noDeps}
            {plan.tasks
              .filter((other) => other.id !== task.id)
              .map((other) => (
                <label key={other.id}>
                  <input
                    type="checkbox"
                    checked={task.dependsOn.includes(other.id)}
                    onChange={(e) =>
                      patch(i, {
                        dependsOn: e.target.checked
                          ? [...task.dependsOn, other.id]
                          : task.dependsOn.filter((d) => d !== other.id),
                      })
                    }
                  />
                  {other.id}
                </label>
              ))}
          </div>
          {/* 新しい「並列」：画像を作る作業かを、人が決める（枚数から、費用の見込みを出す。開始が、このお金の承認） */}
          {run.direct && (
            <div className="small needs-editor">
              <label>
                <input
                  type="checkbox"
                  checked={task.needs?.includes('image') ?? false}
                  onChange={(e) => {
                    const others = (task.needs ?? []).filter((n) => n !== 'image')
                    const needs = e.target.checked ? [...others, 'image'] : others
                    patch(i, { needs: needs.length > 0 ? needs : undefined, images: e.target.checked ? (task.images ?? 1) : undefined })
                  }}
                />{' '}
                {t.plan.needImage}
              </label>
              {task.needs?.includes('image') && (
                <label>
                  {' '}
                  {t.plan.imageCount}
                  <input
                    type="number"
                    min={1}
                    max={MAX_TASK_IMAGES}
                    value={task.images ?? 1}
                    onChange={(e) => patch(i, { images: Math.min(MAX_TASK_IMAGES, Math.max(1, Math.round(Number(e.target.value) || 1))) })}
                  />
                </label>
              )}
              {MEDIA_NEEDS.map((need) => (
                <span key={need}>
                  {' '}
                  <label>
                    <input
                      type="checkbox"
                      checked={task.needs?.includes(need) ?? false}
                      onChange={(e) => {
                        const others = (task.needs ?? []).filter((n) => n !== need)
                        const needs = e.target.checked ? [...others, need] : others
                        const media = { ...task.media }
                        if (e.target.checked) media[need] = media[need] ?? 1
                        else delete media[need]
                        patch(i, { needs: needs.length > 0 ? needs : undefined, media: Object.keys(media).length > 0 ? media : undefined })
                      }}
                    />{' '}
                    {t.plan.needMedia[need]}
                  </label>
                  {task.needs?.includes(need) && (
                    <label>
                      {' '}
                      {t.plan.mediaCount}
                      <input
                        type="number"
                        min={1}
                        max={MAX_TASK_MEDIA}
                        value={task.media?.[need] ?? 1}
                        onChange={(e) => patch(i, { media: { ...task.media, [need]: Math.min(MAX_TASK_MEDIA, Math.max(1, Math.round(Number(e.target.value) || 1))) } })}
                      />
                    </label>
                  )}
                </span>
              ))}
              {/* エージェントの作業者：ネット・MCP を、この回だけ使わせるか（既定は、使わせない） */}
              {(plan.cards?.find((c) => c.seatId === task.seatId)?.abilities ?? [])
                .filter((a) => a === 'network' || a.startsWith('mcp:') || isBrowserNeed(a))
                .map((ability) => (
                  <label key={ability}>
                    {' '}
                    <input
                      type="checkbox"
                      checked={task.needs?.includes(ability) ?? false}
                      onChange={(e) => {
                        const others = (task.needs ?? []).filter((n) => n !== ability)
                        const needs = e.target.checked ? [...others, ability] : others
                        patch(i, { needs: needs.length > 0 ? needs : undefined, revoked: toggleRevoked(task, ability, true) })
                      }}
                    />{' '}
                    {needLabel(ability)}
                  </label>
                ))}
            </div>
          )}
          <NeedsView task={task} plan={plan} onRevoke={(revoked) => patch(i, { revoked })} />
          <label className="small" title={t.plan.checkpointHint}>
            <input type="checkbox" checked={task.checkpoint === true} onChange={(e) => patch(i, { checkpoint: e.target.checked || undefined })} /> {t.plan.checkpoint}
          </label>
          {/* チャットの作業者が画像を作る作業：作った画像を、リポジトリのどこに置くか */}
          {(task.needs?.some((n) => n === 'image' || (MEDIA_NEEDS as string[]).includes(n)) || (task.imageFiles?.length ?? 0) > 0) && !isAgentSeat(conv.seats.find((s) => s.id === task.seatId) ?? { id: '', name: '', providerId: '', modelId: '' }) && (
            <label className="stack">
              <span className="small muted">{t.plan.imageFiles}</span>
              <DraftArea
                rows={2}
                value={(task.imageFiles ?? []).join('\n')}
                onCommit={(text) => {
                  const files = text.split('\n').map((l) => l.trim()).filter(Boolean)
                  patch(i, { imageFiles: files.length > 0 ? files : undefined })
                }}
              />
            </label>
          )}
          {(run.previous?.length ?? 0) > 0 && (
            <div className="deps small">
              <span className="muted">{t.plan.previous}{t.common.colon}</span>
              {run.previous!.map((name) => (
                <label key={name}>
                  <input
                    type="checkbox"
                    checked={task.previous?.includes(name) ?? false}
                    onChange={(e) => {
                      const next = e.target.checked ? [...(task.previous ?? []), name] : (task.previous ?? []).filter((n) => n !== name)
                      patch(i, { previous: next.length > 0 ? next : undefined })
                    }}
                  />
                  {name}
                </label>
              ))}
            </div>
          )}
          {attachments.length > 0 && (
            <div className="deps small">
              <span className="muted">{t.plan.attachments}{t.common.colon}</span>
              {attachments.map((a) => (
                <label key={a.name}>
                  <input
                    type="checkbox"
                    checked={task.attachments?.includes(a.name) ?? false}
                    onChange={(e) =>
                      patch(i, {
                        attachments: e.target.checked ? [...(task.attachments ?? []), a.name] : (task.attachments ?? []).filter((n) => n !== a.name),
                      })
                    }
                  />
                  {a.name}
                </label>
              ))}
            </div>
          )}
        </div>
      ))}
      <button onClick={addTask}>+ {t.plan.addTask}</button>
      {problem && <p className="warning small">{planErrorLabel(problem)}</p>}
      <UnknownCostNote tasks={plan.tasks} seats={conv.seats} />
      {agentsMeantAsReviewers(conv.seats, plan.tasks).length > 0 && <p className="warning small">{t.plan.agentNotReviewer(agentsMeantAsReviewers(conv.seats, plan.tasks).join(t.common.comma))}</p>}
      <SecretsApprovalNote conv={conv} tasks={plan.tasks} seats={conv.seats} />
      {paid > 0 && <p className="warning small">{t.plan.images.total(fmtCost(paid))}</p>}
      {mediaUsd > 0 && <p className="warning small">{t.plan.media.total(fmtCost(mediaUsd))}</p>}
      {mediaKeyUsd > 0 && <p className="warning small">{t.plan.media.keyTotal(fmtCost(mediaKeyUsd))}</p>}
      <p className="planned-line">{t.plan.calls(run.plannedCalls.min, run.plannedCalls.max)}</p>
      <UnlimitedNote conv={conv} />
      <div className="plan-actions">
        <button className="primary" disabled={!!problem} onClick={() => approvePlan(conv.id)}>
          {run.direct ? t.plan.directStart : t.plan.approve}
        </button>
        {!run.direct && <button onClick={() => regeneratePlan(conv.id)}>{t.plan.regenerate}</button>}
        <button onClick={() => cancelPlan(conv.id)}>{t.plan.cancel}</button>
      </div>
    </div>
  )
}

const needLabel = (need: string): string => (need.startsWith('mcp:') ? t.plan.needMcp(need.slice(4)) : (t.plan.need[need] ?? need))

/** ネット・MCP の行：この作業で許すもの（計画の承認が、その作業だけの許可）。書き込みと、外のサイトを開くブラウザは、目立たせる */
function AccessView({ task, plan, onRevoke }: { task: PlanTask; plan: Plan; onRevoke?: (revoked: string[] | undefined) => void }) {
  const servers = useApp((s) => s.mcp)
  const rows = accessRows(task, plan.cards, servers)
  if (rows.length === 0) return null
  return (
    <div className="access small" role="group" aria-label={t.plan.access.title}>
      <span className="muted">{t.plan.access.title}</span>
      {rows.map((row) => {
        const strong = row.granted && (row.kind === 'network' || row.kind === 'engine' || row.write === true || row.outside === true || row.paid === true)
        const label =
          row.kind === 'network'
            ? t.plan.access.network
            : row.kind === 'browser' || row.kind === 'engine'
              ? t.plan.need[row.need]
              : row.kind === 'own'
              ? t.plan.access.own(row.need.slice(4))
              : [
                t.plan.needMcp(row.need.slice(4)),
                row.write === undefined ? '' : row.write ? t.plan.access.write : t.plan.access.read,
                row.reach === 'browser' ? (row.outside ? t.plan.access.browserOutside : t.plan.access.browserLocal) : '',
                row.paid ? t.plan.access.paid : '',
                row.blocked ? t.plan.access.blocked : '',
              ]
                .filter(Boolean)
                .join(t.common.listSep)
        return (
          <label key={row.need} className={`access-row${strong ? ' warning' : ''}`}>
            <input type="checkbox" checked={row.granted} disabled={!onRevoke} onChange={(e) => onRevoke?.(toggleRevoked(task, row.need, e.target.checked))} /> {label}
          </label>
        )
      })}
      {rows.some((row) => row.kind === 'engine') && <div className="warning">{t.plan.access.engineWarn}</div>}
      {rows.some((row) => row.need === 'browser:web' && row.granted) && <SitesView task={task} />}
      <span className="muted">{t.plan.access.hint}</span>
    </div>
  )
}

/** 内蔵ブラウザで開くサイト（と、Tripo のサイトで 3D を作るときの注意）。エージェントの作業は AccessView の中、チャットの席の作業は NeedsView に出す（0.6.11） */
function SitesView({ task }: { task: PlanTask }) {
  return (
    <div className="plan-sites small">
      <span className="muted">{t.plan.sites.title}</span> {task.sites && task.sites.length > 0 ? task.sites.map((s) => <code key={s}>{s}</code>) : <span className="warning">{t.plan.sites.none}</span>}
      <div className="muted">{t.plan.sites.hint}</div>
      {web3dTask(task) && <div className="warning">{t.plan.sites.tripo}</div>}
    </div>
  )
}

/** 0.6.11：チャットの席（エージェントでない）の作業で、内蔵ブラウザの外のサイト（browser:web）を、外さずに使うか */
function chatSeatWeb(task: PlanTask, plan: Plan): boolean {
  const card = plan.cards?.find((c) => c.seatId === task.seatId)
  return card?.kind !== 'agent' && (task.needs ?? []).includes('browser:web') && !(task.revoked ?? []).includes('browser:web')
}

/** 要る機能と、担当の作業者が持っているか（✓✗）。足りなければ注意。画像を作る作業は、その見込みの枚数と金額 */
function NeedsView({ task, plan, onRevoke }: { task: PlanTask; plan: Plan; onRevoke?: (revoked: string[] | undefined) => void }) {
  const rows = needRows(task, plan.cards)
  if (rows.length === 0) return null
  const missing = rows.filter((r) => !r.ok)
  const nobody = missing.filter((r) => r.others.length === 0)
  const seat = plan.cards?.find((c) => c.seatId === task.seatId)?.name ?? task.seatId
  const image = imageEstimates({ ...plan, tasks: [task] })[0]
  const media = mediaEstimates({ ...plan, tasks: [task] })
  const shots = browserEstimates({ ...plan, tasks: [task] })[0]
  const agents = browserAgentsFor(task, plan)
  return (
    <div className="needs small">
      <span className="muted">{t.plan.needs}{t.common.colon}</span>
      {rows.map((r) => (
        <span key={r.need} className={`need ${r.ok ? 'ok' : 'missing'}`} title={r.revoked ? t.plan.access.revoked : r.ok ? t.plan.needHas : t.plan.needMissing}>
          {r.ok ? '✓' : '✗'} {needLabel(r.need)}
        </span>
      ))}
      <AccessView task={task} plan={plan} onRevoke={onRevoke} />
      {/* 0.6.11：チャットの席（API キー）の作業も、内蔵ブラウザで外のサイトを開くなら、開くサイトと Tripo の注意を出す（エージェントは AccessView の中に出る） */}
      {chatSeatWeb(task, plan) && <SitesView task={task} />}
      {missing.length > 0 && missing.length > nobody.length && (
        <div className="warning">
          {t.plan.needWarn(
            seat,
            missing.filter((r) => r.others.length > 0).map((r) => needLabel(r.need)).join(t.common.comma),
            [...new Set(missing.flatMap((r) => r.others))].join(t.common.comma),
          )}
        </div>
      )}
      {nobody.length > 0 && <div className="warning">{t.plan.needNobody(nobody.map((r) => needLabel(r.need)).join(t.common.comma))}</div>}
      {image && (
        <div className="muted">
          {image.billing === 'subscription'
            ? t.plan.images.subscription(image.count)
            : image.usd === undefined
              ? t.plan.images.keyUnknown(image.count)
              : image.billing === 'key'
                ? t.plan.images.key(image.count, fmtCost(image.usd))
                : t.plan.images.approval(image.count, fmtCost(image.usd))}
        </div>
      )}
      {image?.model && <div className="muted">{t.plan.images.model(image.model)}</div>}
      {image && plan.imageAsked?.missing && <div className="warning">{t.plan.images.askedMissing(t.images.vendor[plan.imageAsked.vendor] ?? plan.imageAsked.vendor)}</div>}
      {shots && <div className="muted">{t.plan.browserShots(shots.maxCalls, shots.tokens.toLocaleString(), shots.usd !== undefined ? fmtCost(shots.usd) : undefined)}</div>}
      {agents.length > 0 && <div className="warning">{t.plan.browserAgent(agents.join(t.common.comma))}</div>}
      {media.map((m) => (
        <div key={m.need} className="muted">
          {m.billing === 'key'
            ? m.usd === undefined
              ? t.plan.media.keyUnknown(t.plan.need[m.need] ?? m.need, m.count)
              : t.plan.media.key(t.plan.need[m.need] ?? m.need, m.count, fmtCost(m.usd))
            : m.usd === undefined
              ? t.plan.media.unknown(t.plan.need[m.need] ?? m.need, m.count)
              : t.plan.media.approval(t.plan.need[m.need] ?? m.need, m.count, fmtCost(m.usd))}
        </div>
      ))}
    </div>
  )
}

const PART_LABEL: Record<SeatPart, string> = { lead: t.manager.part.lead, work: t.manager.part.work, review: t.manager.part.review }

/** 役回りの印（指揮・作業・レビュー） */
function PartBadge({ part }: { part: SeatPart | undefined }) {
  return part ? <span className={`part-badge ${part}`}>{PART_LABEL[part]}</span> : null
}

const doingText = (d: Pick<Doing, 'what' | 'taskId'>): string => t.manager.doing[d.what](d.taskId ?? '')

const fmtClock = (at: number): string => {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 指揮の流れ：段階の並び（いまの段階を目立たせる）、いま動いている席、時系列の記録 */
function Conductor({ conv, run, entries }: { conv: Conversation; run: RunRecord; entries: Entry[] }) {
  const { phase, halted } = phaseOf(run, entries)
  const at = PHASES.indexOf(phase)
  const doing = nowDoing(run, entries, conv.mode, conv.seats)
  const timeline = timelineOf(entries, run.plan, conv.mode, conv.seats)
  const looking = run.board?.some((s) => s.checkpoint === 'waiting') === true
  const waiting =
    run.status === 'awaiting_approval'
      ? t.manager.waiting.approval
      : looking && (run.status === 'awaiting_decision' || run.status === 'running')
        ? t.manager.waiting.checkpoint
        : run.status === 'awaiting_decision'
          ? t.manager.waiting.decision
          : run.status === 'interrupted'
            ? t.manager.waiting.interrupted
            : ''
  return (
    <div className="conductor">
      <ol className="phases" aria-label={t.manager.flow}>
        {PHASES.map((p, i) => (
          <li key={p} className={`phase${i < at || phase === 'done' ? ' past' : ''}${i === at && phase !== 'done' ? (halted ? ' halted' : ' now') : ''}`} aria-current={i === at ? 'step' : undefined}>
            <span className="phase-dot" aria-hidden="true">
              {i < at || phase === 'done' ? '✓' : i + 1}
            </span>
            {t.manager.phase[p]}
          </li>
        ))}
      </ol>
      {(doing.length > 0 || waiting) && (
        <div className="doing" role="status">
          <span className="muted small">{t.manager.now}</span>
          {waiting && <span className="doing-item waiting">{waiting}</span>}
          {doing.map((d, i) => (
            <span key={i} className="doing-item">
              <PartBadge part={d.part} />
              <strong>{d.seatName}</strong>
              <span>{doingText(d)}</span>
              {d.activity && <span className="muted small">{t.common.paren(d.activity)}</span>}
              <span className="pulse" aria-hidden="true" />
            </span>
          ))}
        </div>
      )}
      {timeline.length > 0 && (
        <details className="timeline" open={run.status === 'running'}>
          <summary className="small muted">{t.manager.timeline(timeline.length)}</summary>
          <ol>
            {timeline.map((item) => (
              <TimelineRow key={item.id} item={item} />
            ))}
          </ol>
        </details>
      )}
    </div>
  )
}

function TimelineRow({ item }: { item: TimelineItem }) {
  return (
    <li className={`timeline-row ${item.state}`}>
      <span className="timeline-time small muted">{fmtClock(item.at)}</span>
      <PartBadge part={item.part} />
      <strong>{item.seatName}</strong>
      <span>
        {doingText(item)}
        {item.attempt && item.attempt > 1 && item.what === 'task' ? t.manager.attempt(item.attempt) : ''}
      </span>
      <span className={`timeline-state ${item.state}`}>{t.manager.state[item.state]}</span>
    </li>
  )
}

/** 計画の図：先に終わる作業が左。線は、先に終わっている必要がある作業から。動いている作業を、目立たせる */
function PlanGraphView({ plan, board, seats }: { plan: Plan; board: TaskState[]; seats: Seat[] }) {
  const graph = planGraph(plan)
  // 1つだけの計画・並べるだけの計画（線が無い）でも、図にする（どれが動いているかが、ひと目で分かる）
  const W = 168
  const H = 58
  const GAP_X = 44
  const GAP_Y = 14
  const x = (col: number): number => col * (W + GAP_X)
  const y = (row: number): number => row * (H + GAP_Y)
  const pos = new Map(graph.nodes.map((n) => [n.id, n]))
  const width = graph.cols * W + (graph.cols - 1) * GAP_X
  const height = Math.max(1, graph.rows) * H + (Math.max(1, graph.rows) - 1) * GAP_Y
  return (
    <div className="plan-graph-scroll" role="img" aria-label={t.manager.graph}>
      <div className="plan-graph" style={{ width, height }}>
        <svg width={width} height={height} aria-hidden="true">
          {graph.edges.map((e) => {
            const a = pos.get(e.from)!
            const b = pos.get(e.to)!
            const x1 = x(a.col) + W
            const y1 = y(a.row) + H / 2
            const x2 = x(b.col)
            const y2 = y(b.row) + H / 2
            const mid = (x1 + x2) / 2
            const done = board.find((s) => s.taskId === e.from)?.status === 'done'
            return <path key={`${e.from}-${e.to}`} className={done ? 'edge done' : 'edge'} d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`} />
          })}
        </svg>
        {graph.nodes.map((n) => {
          const task = plan.tasks.find((tk) => tk.id === n.id)!
          const state = board.find((s) => s.taskId === n.id)
          const status = state?.status ?? 'waiting'
          return (
            <a key={n.id} href={`#task-${n.id}`} className={`graph-node ${status}`} style={{ left: x(n.col), top: y(n.row), width: W, height: H }} title={task.instruction}>
              <span className="graph-node-head">
                <strong>{n.id}</strong>
                <StatusMark tone={taskTone(status)} label={t.board.status[status]} className={status === 'unverified' ? 'strong' : ''} />
              </span>
              <span className="graph-node-seat small">{seats.find((s) => s.id === task.seatId)?.name ?? '—'}</span>
            </a>
          )
        })}
      </div>
    </div>
  )
}

/** 最終報告の頭に出す、短いまとめ（数は、アプリが数えたもの） */
function SummaryBar({ plan, board }: { plan: Plan; board: TaskState[] }) {
  const s = runSummary(plan, board)
  return (
    <div className="run-summary small" role="status">
      <strong>{t.manager.summary.title}</strong>
      <span>{t.manager.summary.tasks(s.tasks, s.passed)}</span>
      {s.forced > 0 && <span className="warning">{t.manager.summary.forced(s.forced)}</span>}
      {s.acceptedUnverified > 0 && <span className="warning">{t.manager.summary.unverified(s.acceptedUnverified)}</span>}
      {s.aborted > 0 && <span className="error-text">{t.manager.summary.aborted(s.aborted)}</span>}
      {s.criteriaTotal > 0 && <span>{t.manager.summary.criteria(s.criteriaMet, s.criteriaTotal)}</span>}
      <span>{t.manager.summary.rejects(s.rejects)}</span>
    </div>
  )
}

/** 完成の条件の一覧：条件ごとに、✓（満たしている）・✗（満たしていない）・○（まだ確認していない）と、根拠 */
function CriteriaList({ task, state }: { task: PlanTask; state: TaskState }) {
  const rows = criteriaRows(task, state)
  return (
    <ul className="criteria">
      {rows.map((row, i) => {
        // 確認する側が画像を見られなかった条件は、人が確かめる（合否には数えない）
        const mark = !row.verdict ? 'pending' : row.verdict.human ? 'human' : row.verdict.met ? 'met' : 'unmet'
        return (
          <li key={i} className={`criterion ${mark}`}>
            <span className="criterion-mark" title={t.manager.criterion[mark]} aria-label={t.manager.criterion[mark]}>
              {mark === 'met' ? '✓' : mark === 'unmet' ? '✗' : mark === 'human' ? '👁' : '○'}
            </span>
            <span className="criterion-body">
              <span>{row.text}</span>
              {row.verdict && <span className="criterion-evidence small muted">{row.verdict.evidence || t.manager.noEvidence}</span>}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

/** 0.5.5：動かして確かめたこと（確かめることごとの判定）と、そのときの画面の写し。確かめられなかったときは、その理由 */
function PlayCheckBox({ task, state }: { task: PlanTask; state: TaskState }) {
  const checks = task.playChecks ?? []
  const check = state.playCheck
  if (checks.length === 0 && !check) return null
  const results = check?.results
  return (
    <div className="play-check small">
      <div className="muted">
        🖥 {t.board.playCheck.title}
        {results ? `${t.common.paren(t.manager.criteriaCount(results.filter((r) => r.met).length, checks.length))}` : ''}
        {check?.status === 'checking' ? ` ${t.board.playCheck.checking(check.browser ?? '')}` : ''}
      </div>
      {check?.status === 'skipped' && <div className="warning">{check.reason === 'check_off' ? t.board.playCheck.off : t.board.playCheck.skipped(playCheckReason(check.reason ?? ''))}</div>}
      <ul className="criteria">
        {checks.map((text, i) => {
          const v = results?.[i]
          const mark = !v ? 'pending' : v.met ? 'met' : 'unmet'
          return (
            <li key={i} className={`criterion ${mark}`}>
              <span className="criterion-mark" title={t.manager.criterion[mark]} aria-label={t.manager.criterion[mark]}>
                {mark === 'met' ? '✓' : mark === 'unmet' ? '✗' : '○'}
              </span>
              <span className="criterion-body">
                <span>{text}</span>
                {v && <span className="criterion-evidence small muted">{v.evidence || t.manager.noEvidence}</span>}
              </span>
            </li>
          )
        })}
      </ul>
      {check?.shots && check.shots.length > 0 && <ShotThumbs shots={check.shots} />}
    </div>
  )
}

/** 最終報告に添える、動かして確かめたときの画面の写し（作業ごと。確かめられなかった作業は、その理由） */
function PlayShotsReport({ plan, board }: { plan: Plan; board: TaskState[] }) {
  const rows = plan.tasks.map((task) => ({ task, check: board.find((s) => s.taskId === task.id)?.playCheck })).filter((r) => r.check)
  if (rows.length === 0) return null
  return (
    <div className="play-check-report">
      <div className="small muted">🖥 {t.board.playCheck.report}</div>
      {rows.map(({ task, check }) => (
        <div key={task.id} className="small">
          <strong>{task.id}</strong>
          {check?.results ? `${t.common.paren(t.manager.criteriaCount(check.results.filter((r) => r.met).length, check.results.length))}` : ''}
          {check?.status === 'skipped' && <span className="warning"> {check.reason === 'check_off' ? t.board.playCheck.off : t.board.playCheck.skipped(playCheckReason(check.reason ?? ''))}</span>}
          {check?.shots && check.shots.length > 0 && <ShotThumbs shots={check.shots} />}
        </div>
      ))}
    </div>
  )
}

/** 動かして確かめたときの画面の写し（小さい写し） */
function ShotThumbs({ shots }: { shots: NonNullable<TaskState['images']> }) {
  return (
    <div className="thumbs">
      {shots.map((img) =>
        img.thumb ? (
          <figure key={img.ref.id} className="thumb">
            <img src={img.thumb} alt={img.name} title={img.name} />
            <figcaption className="small muted">{img.name}</figcaption>
          </figure>
        ) : null,
      )}
    </div>
  )
}

/** 動かして確かめられなかった理由を、やさしい文にする */
function playCheckReason(reason: string): string {
  const r = t.board.playCheck.reasons
  const code = reason.split(':')[0].trim()
  if (code === 'play_unsupported') return r.engine(t.play.unsupportedName[reason.split(':')[1]?.trim() ?? ''] ?? reason.split(':')[1]?.trim() ?? '')
  return (r as unknown as Record<string, string | undefined>)[code] ?? r.other(reason.slice(0, 200))
}

/** 長い指示書は、頭だけを見せて、「全部見る」で開く */
function Instruction({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const long = text.length > 280 || text.split('\n').length > 6
  return (
    <div className="task-instruction">
      <div className={`pre small${long && !open ? ' clamp' : ''}`}>{text}</div>
      {long && (
        <button type="button" className="link small" onClick={() => setOpen((o) => !o)}>
          {open ? t.manager.less : t.manager.more}
        </button>
      )}
    </div>
  )
}

/** 作業の成果物の画像（小さい写し）と、エージェントが自前で作った画像の枚数と費用 */
function TaskImages({ state, entries }: { state: TaskState; entries: Entry[] }) {
  const made = entries.filter((e) => e.agentImages)
  const count = made.reduce((n, e) => n + (e.agentImages?.count ?? 0), 0)
  const usd = made.reduce((n, e) => n + (e.agentImages?.costUsd ?? 0), 0)
  const subscription = made.some((e) => e.agentImages?.subscription)
  // 0.6.52：料金の分からない画像（API キーで動いたかもしれない Codex など）を、0 ドルと見せない
  const unpriced = !subscription && made.every((e) => e.agentImages?.costUsd === undefined)
  if (!state.images?.length && count === 0) return null
  return (
    <div className="task-images">
      {count > 0 && (
        <div className="small muted">{subscription ? t.board.agentImagesPlan(count) : unpriced ? t.board.agentImagesUnpriced(count) : t.board.agentImages(count, fmtCost(usd, true))}</div>
      )}
      {state.images && state.images.length > 0 && (
        <div className="thumbs">
          {state.images.map((img) =>
            img.thumb ? (
              <figure key={img.ref.id} className="thumb">
                <img src={img.thumb} alt={img.name} title={img.name} />
                <figcaption className="small muted">{img.name}</figcaption>
              </figure>
            ) : (
              <span key={img.ref.id} className="small muted">
                {img.name}
              </span>
            ),
          )}
        </div>
      )}
    </div>
  )
}

/** 0.6.13：聞かずに通した・黙って止めた送信の、行き先と件数（多い順に 8 つまで） */
function sendList(sends: { site: string; passed: number; blocked: number }[], key: 'passed' | 'blocked'): string {
  const list = sends.filter((s) => s[key] > 0).sort((a, b) => b[key] - a[key])
  const head = list.slice(0, 8).map((s) => t.board.sendCount(s.site, s[key]))
  return head.join(t.common.comma) + (list.length > 8 ? t.board.sendMore(list.length - 8) : '')
}

/** 何を許して、何を使ったか（ネット・MCP。回数で料金がかかる道具は、目立たせる） */
function AccessUsage({ state }: { state: TaskState }) {
  const access = state.agent?.access
  if (!access || (!access.network && access.mcp.length === 0 && !access.mcpNote && !access.secretsNote && !access.engineNote && !access.sites?.length)) return null
  const paid = access.calls.filter((c) => c.paid).reduce((n, c) => n + c.count, 0)
  return (
    <div className="small muted access-usage">
      {t.board.accessUsage(access.network, access.mcp.join(t.common.comma), access.calls.map((c) => `${c.server}${t.common.colon}${c.tool}×${c.count}`).join(t.common.comma), access.refused)}
      {paid > 0 && <span className="warning"> {t.board.accessPaid(paid)}</span>}
      {(access.sites?.length ?? 0) > 0 && <div>{t.board.browserSites(access.sites!.join(t.common.comma), access.shots?.length ?? 0)}</div>}
      {(access.sends ?? []).some((s) => s.passed > 0) && <div>{t.board.browserPassed(sendList(access.sends!, 'passed'))}</div>}
      {(access.sends ?? []).some((s) => s.blocked > 0) && <div>{t.board.browserBlocked(sendList(access.sends!, 'blocked'))}</div>}
      {access.mcpNote && <div className="warning">{access.mcpNote}</div>}
      {access.secretsNote && <div className="warning">{access.secretsNote}</div>}
      {access.engineNote && <div className="muted">{access.engineNote}</div>}
    </div>
  )
}

interface BoardProps {
  conv: Conversation
  run: RunRecord
  convId: string
  /** 確認不能のタスクについて、ユーザーの判断を待っているか */
  deciding: boolean
  plan: Plan
  board: TaskState[]
  seats: Seat[]
  entries: Entry[]
  /** 確認とレビューの発言（差し戻しの記録を、吹き出しで出すため） */
  reviews: Entry[]
}

function Board({ conv, run, convId, deciding, plan, board, seats, entries, reviews }: BoardProps) {
  return (
    <div className="board">
      <h3>{t.board.title}</h3>
      {run.autoApproved && <p className="small muted">{run.autoApprove ? t.board.autoApproved : t.board.autoApprovedSmall}</p>}
      <PlanGraphView plan={plan} board={board} seats={seats} />
      <InterruptedBanner conv={conv} run={run} />
      {board.some((s) => s.checkpoint === 'waiting') && (
        <div className="checkpoint-banner" role="alert">
          <span>👀 {t.board.checkpointBanner}</span>
        </div>
      )}
      {deciding && board.some((s) => s.status === 'unverified') && (
        <div className="unverified-banner" role="alert">
          <span>⚠ {t.board.unverifiedBanner}</span>
          <button onClick={() => cancelPlan(convId)}>{t.board.cancelRun}</button>
        </div>
      )}
      <div className="board-grid">
        {plan.tasks.map((task) => {
          const state = board.find((s) => s.taskId === task.id)
          if (!state) return null
          const attempts = entries.filter((e) => e.taskId === task.id)
          const latest = attempts[attempts.length - 1]
          const older = attempts.slice(0, -1)
          const rejections = rejectionsOf(task, reviews, conv.mode)
          const active = state.status === 'working' || state.status === 'reviewing' || state.status === 'rejected'
          return (
            <article key={task.id} id={`task-${task.id}`} className={`task-card ${state.status}${active && run.status === 'running' ? ' active' : ''}`}>
              <header className="task-head">
                <strong>{task.id}</strong>
                <PartBadge part="work" />
                <span>{seats.find((s) => s.id === task.seatId)?.name ?? latest?.speakerName ?? '—'}</span>
                <StatusMark tone={taskTone(state.status)} label={t.board.status[state.status]} className={state.status === 'unverified' ? 'strong' : ''} />
                {task.checkpoint && <span className="tag checkpoint">{t.board.checkpointBadge}</span>}
              </header>
              {task.fix && <div className="small fix-label">{t.board.fix[task.fix.kind](task.fix.task ?? '')}</div>}
              {task.added && <div className="small fix-label">{t.board.added}</div>}
              <div className="small muted">
                {t.board.counts(state.attempts, state.rejects)}
                {state.humanRejects ? ` ${t.board.humanRejects(state.humanRejects)}` : ''}
              </div>
              {state.checkpoint === 'waiting' && <CheckpointBox convId={convId} run={run} plan={plan} board={board} task={task} />}
              {state.secretsAsk && state.secretsAsk.length > 0 && run.status === 'running' && <SecretsAskBox convId={convId} taskId={task.id} files={state.secretsAsk} />}
              <AccessUsage state={state} />
              {state.placed && state.placed.length > 0 && <div className="small muted">{t.board.placed(state.placed.join(t.common.comma))}</div>}
              {/* 指示と、合格の条件は、最初から見せる */}
              <div className="small muted">{t.plan.instructionShort}</div>
              <Instruction text={task.instruction} />
              <div className="small muted">
                {t.plan.doneCriteria}
                {state.verdicts ? `${t.common.paren(t.manager.criteriaCount(state.verdicts.filter((c) => c.met).length, criteriaOf(task.doneCriteria).length))}` : ''}
              </div>
              <CriteriaList task={task} state={state} />
              <PlayCheckBox task={task} state={state} />
              {task.attachments && task.attachments.length > 0 && (
                <div className="small muted">
                  {t.plan.attachments}{t.common.colon}{task.attachments.join(t.common.comma)}
                </div>
              )}
              {/* 差し戻しの理由は、指揮の席からの吹き出しで（古い順） */}
              {rejections.map((r) => (
                <div key={r.entryId} className="bubble reject">
                  <div className="bubble-head small">
                    <PartBadge part="lead" />
                    <strong>{r.seatName}</strong>
                    <span className="muted">{t.manager.rejected(r.attempt)}</span>
                  </div>
                  <div className="pre small">{r.text}</div>
                </div>
              ))}
              {state.status === 'done' && !state.forced && !state.acceptedUnverified && state.reason && (
                <div className="bubble pass">
                  <div className="bubble-head small">
                    <PartBadge part="lead" />
                    <span className="muted">{t.board.reviewReason}</span>
                  </div>
                  <div className="pre small">{state.reason}</div>
                </div>
              )}
              {state.issues && state.issues.length > 0 && state.status === 'done' && (
                <ul className="issues small">
                  {state.issues.map((issue, i) => (
                    <li key={i}>
                      <span className={`tag ${issue.severity}`}>{t.manager.severity[issue.severity]}</span> {issue.note}
                    </li>
                  ))}
                </ul>
              )}
              {state.forced && <div className="warning small">{t.board.forced}</div>}
              {state.acceptedUnverified && <div className="warning small">{t.board.acceptedUnverified}</div>}
              {state.status === 'unverified' && (
                <div className="unverified-box">
                  <strong>⚠ {t.board.unverifiedNote}</strong>
                  <details>
                    <summary className="small">{t.board.unverifiedRaw}</summary>
                    <div className="pre small">{state.reason}</div>
                  </details>
                  {deciding && (
                    <div className="plan-actions">
                      <button className="primary" onClick={() => decideTask(convId, task.id, 'accept')}>
                        {t.board.accept}
                      </button>
                      <button onClick={() => decideTask(convId, task.id, 'redo')}>{t.board.redo}</button>
                    </div>
                  )}
                </div>
              )}
              <TaskImages state={state} entries={attempts} />
              <RecoveryBox conv={conv} run={run} task={task} state={state} />
              <AgentTaskPanel conv={conv} run={run} task={task} state={state} />
              {state.agent && showPlayBox(run, state.agent.key) && <PlayBox conv={conv} run={run} taskKey={state.agent.key} task={state} />}
              {run.direct && <LaterBox conv={conv} run={run} task={task} state={state} />}
              {state.status === 'aborted' && state.abortReason && !state.recovery && (
                <div className="error-text small">
                  {t.board.abortReason[state.abortReason]}
                  {state.error ? `${t.common.paren(cardError(state.error))}` : ''}
                </div>
              )}
              <div className="small muted">{t.board.deliverable}</div>
              {latest ? <EntryView entry={latest} /> : <div className="small muted">{t.board.noDeliverable}</div>}
              {older.length > 0 && (
                <details>
                  <summary className="small muted">{t.board.olderAttempts(older.length)}</summary>
                  {older.map((e) => (
                    <EntryView key={e.id} entry={e} />
                  ))}
                </details>
              )}
            </article>
          )
        })}
      </div>
    </div>
  )
}

/** 全体の完成の条件（1行に1つ）。3〜5個でなければ、注意を出す（始めるのは止めない） */
function OverallEditor({ plan, onChange }: { plan: Plan; onChange: (criteria: string[]) => void }) {
  const criteria = plan.overallCriteria ?? []
  return (
    <label className="stack overall-editor">
      <span className="small">
        <strong>{t.plan.overall}</strong>
        <span className="muted">{t.common.paren(t.plan.overallHint)}</span>
      </span>
      <DraftArea
        rows={4}
        value={criteria.join('\n')}
        onCommit={(text) =>
          onChange(
            text
              .split('\n')
              .map((l) => l.replace(/^\s*(?:[-*・•]|\d+[.)．])\s*/, '').trim())
              .filter(Boolean)
              .slice(0, 10),
          )
        }
      />
      {(criteria.length < 3 || criteria.length > 5) && <span className="warning small">{t.plan.overallWarn(criteria.length)}</span>}
    </label>
  )
}

/**
 * この作業場所の秘密を、テストに渡す前の確かめ（0.5.4）：この実行で作業者が書き換えた台本の一覧を見せる。
 * OK なら、いまの中身を覚えて、秘密を渡してテストをやり直す。渡さないなら、そのまま確認へ進む
 */
function SecretsAskBox({ convId, taskId, files }: { convId: string; taskId: string; files: string[] }) {
  return (
    <div className="checkpoint-box access-ask" role="group" aria-label={t.board.secretsAsk.title}>
      <strong>🔑 {t.board.secretsAsk.title}</strong>
      <div className="small">{t.board.secretsAsk.body}</div>
      <ul className="small secrets-held">
        {files.map((f) => (
          <li key={f}>
            <code>{f}</code>
          </li>
        ))}
      </ul>
      <div className="small muted">{t.board.secretsAsk.hint}</div>
      <div className="plan-actions">
        <button className="primary" onClick={() => decideCheckpoint(convId, taskId, 'secrets_ok')}>
          {t.board.secretsAsk.ok}
        </button>
        <button onClick={() => decideCheckpoint(convId, taskId, 'secrets_skip')}>{t.board.secretsAsk.skip}</button>
      </div>
    </div>
  )
}

/** 止めて見る作業が終わったときの、人の判断：続ける／意見を添えて差し戻す／残りの計画を変えて続ける／止める */
function CheckpointBox({ convId, run, plan, board, task }: { convId: string; run: RunRecord; plan: Plan; board: TaskState[]; task: PlanTask }) {
  const [mode, setMode] = useState<'none' | 'redo' | 'replan'>('none')
  const [notes, setNotes] = useState('')
  // まだ始まっていない作業だけ、変えられる
  const rest = plan.tasks.filter((tk) => board.find((s) => s.taskId === tk.id)?.status === 'waiting')
  const [edits, setEdits] = useState<Record<string, { instruction: string; doneCriteria: string }>>(() => Object.fromEntries(rest.map((tk) => [tk.id, { instruction: tk.instruction, doneCriteria: tk.doneCriteria }])))
  const halt = (): void => (run.status === 'awaiting_decision' ? cancelPlan(convId) : stop(convId))
  const ask = board.find((s) => s.taskId === task.id)?.accessAsk
  if (ask) {
    // 作業者が、途中で「ネット・MCP が要る」と言って止まった：人が、この作業に限って許すかを決める
    return (
      <div className="checkpoint-box access-ask" role="group" aria-label={t.board.accessAsk.title}>
        <strong>🔐 {t.board.accessAsk.title}</strong>
        <div className="small warning">{t.board.accessAsk.needs(ask.needs.map(needLabel).join(t.common.comma))}</div>
        {ask.reason && <div className="small">{t.board.accessAsk.reason(ask.reason)}</div>}
        <div className="small muted">{t.board.accessAsk.hint}</div>
        <div className="plan-actions">
          <button className="primary" onClick={() => decideCheckpoint(convId, task.id, 'grant')}>
            {t.board.accessAsk.grant}
          </button>
          <button onClick={() => decideCheckpoint(convId, task.id, 'deny')}>{t.board.accessAsk.deny}</button>
          <button onClick={halt}>{t.board.checkpointStop}</button>
        </div>
      </div>
    )
  }
  return (
    <div className="checkpoint-box" role="group" aria-label={t.board.checkpointBadge}>
      <strong>👀 {t.board.checkpointWaiting}</strong>
      <div className="plan-actions">
        <button className="primary" onClick={() => decideCheckpoint(convId, task.id, 'continue')}>
          {t.board.checkpointContinue}
        </button>
        <button onClick={() => setMode(mode === 'redo' ? 'none' : 'redo')}>{t.board.checkpointRedo}</button>
        {rest.length > 0 && <button onClick={() => setMode(mode === 'replan' ? 'none' : 'replan')}>{t.board.checkpointReplan}</button>}
        <button onClick={halt}>{t.board.checkpointStop}</button>
      </div>
      {mode === 'redo' && (
        <div className="stack">
          <textarea rows={3} placeholder={t.board.checkpointNotes} aria-label={t.board.checkpointNotes} value={notes} onChange={(e) => setNotes(e.target.value)} />
          <button className="primary" disabled={!notes.trim()} onClick={() => decideCheckpoint(convId, task.id, 'redo', { notes })}>
            {t.board.checkpointRedo}
          </button>
        </div>
      )}
      {mode === 'replan' && (
        <div className="stack">
          <span className="small muted">{t.board.checkpointReplanHint}</span>
          {rest.map((tk) => (
            <div key={tk.id} className="stack">
              <strong className="small">{tk.id}</strong>
              <textarea rows={3} aria-label={`${tk.id} ${t.plan.instructionShort}`} value={edits[tk.id]?.instruction ?? ''} onChange={(e) => setEdits({ ...edits, [tk.id]: { ...edits[tk.id], instruction: e.target.value } })} />
              <textarea rows={3} aria-label={`${tk.id} ${t.plan.doneCriteria}`} value={edits[tk.id]?.doneCriteria ?? ''} onChange={(e) => setEdits({ ...edits, [tk.id]: { ...edits[tk.id], doneCriteria: e.target.value } })} />
            </div>
          ))}
          <button className="primary" onClick={() => decideCheckpoint(convId, task.id, 'replan', { tasks: Object.entries(edits).map(([id, e]) => ({ id, ...e })) })}>
            {t.board.checkpointSend}
          </button>
        </div>
      )}
    </div>
  )
}

/** 仕上げ：全部の作業を合わせた結果での、テストと、全体の条件の ✓✗ と根拠。合わせた結果の画像 */
function FinishingPanel({ finishing, plan }: { finishing: Finishing; plan?: Plan }) {
  const criteria = plan?.overallCriteria ?? []
  return (
    <div className={`finishing ${finishing.status}`} role="region" aria-label={t.finishing.title}>
      <h3>{t.finishing.title}</h3>
      <div className="small">
        <span className={`status ${finishing.status}`}>{t.finishing.status[finishing.status]}</span>
      </div>
      {finishing.verdicts && finishing.verdicts.length > 0 ? (
        <ul className="criteria">
          {finishing.verdicts.map((v, i) => {
            const mark = v.human ? 'human' : v.met ? 'met' : 'unmet'
            return (
              <li key={i} className={`criterion ${mark}`}>
                <span className="criterion-mark" title={t.manager.criterion[mark]} aria-label={t.manager.criterion[mark]}>
                  {mark === 'met' ? '✓' : mark === 'unmet' ? '✗' : '👁'}
                </span>
                <span className="criterion-body">
                  <span>{v.criterion}</span>
                  <span className="criterion-evidence small muted">{v.evidence || t.manager.noEvidence}</span>
                </span>
              </li>
            )
          })}
        </ul>
      ) : criteria.length === 0 ? (
        <p className="small muted">{t.finishing.noCriteria}</p>
      ) : null}
      <div className="small">{finishing.test ? t.finishing.test(finishing.test.command, finishing.test.passed) : finishing.status !== 'running' ? <span className="muted">{t.finishing.noTest}</span> : null}</div>
      {finishing.conflicts > 0 && <div className="small">{t.finishing.conflicts(finishing.conflicts)}</div>}
      {finishing.fixes.length > 0 && <div className="small muted">{t.finishing.fixes(finishing.fixes.join(t.common.comma))}</div>}
      {finishing.rounds > 0 && <div className="small muted">{t.finishing.rounds(finishing.rounds)}</div>}
      {finishing.problem && (
        <div className="warning small">
          <strong>{t.finishing.problem}</strong>
          <div className="pre">{finishing.problem}</div>
        </div>
      )}
      {finishing.images && finishing.images.some((i) => i.thumb) && (
        <div className="task-images">
          <div className="small muted">{t.finishing.images}</div>
          <div className="thumbs">
            {finishing.images
              .filter((i) => i.thumb)
              .slice(0, 8)
              .map((img) => (
                <figure key={img.ref.id} className="thumb">
                  <img src={img.thumb} alt={img.name} title={img.name} />
                  <figcaption className="small muted">{img.name}</figcaption>
                </figure>
              ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** 新しい「並列」の計画：選んだ席の名刺（会社・モデル・使える機能） */
function SeatCardLine({ plan, seatId }: { plan: Plan; seatId: string }) {
  const card = plan.cards?.find((c) => c.seatId === seatId)
  if (!card) return null
  const abilities = card.abilities.map(needLabel).join(t.common.comma)
  return (
    <div className="small muted seat-card-line">
      {t.plan.seatCard(card.vendor, card.model, card.kind === 'agent' ? t.plan.kindAgent : t.plan.kindChat, abilities || t.common.none)}
      {card.destination && <span className="block">{t.plan.destination(card.destination)}</span>}
      {card.playCheck && card.lightModel && <span className="block warn">⚠ {t.plan.checkerLight}</span>}
    </div>
  )
}

/**
 * 新しい「並列」：終わった作業を、あとから見直す。
 * 「別の会社にレビューしてもらう」（エージェントの作業だけ。指摘を出すだけ）と、「マネージャーに任せる」（確認して、不合格なら差し戻す）
 */
function LaterBox({ conv, run, task, state }: { conv: Conversation; run: RunRecord; task: PlanTask; state: TaskState }) {
  const open = run.status === 'completed' && state.status === 'done' && (!run.integration || run.integration.status === 'pending')
  const busy = conv.runs.some((r) => r.status === 'running' || r.status === 'awaiting_approval' || r.status === 'awaiting_decision')
  return (
    <div className="later-box small">
      {state.error === 'no_manager' && <div className="warning">{t.board.later.noManager}</div>}
      {open && (
        <div className="plan-actions">
          {state.agent && (
            <button disabled={busy} title={t.board.later.crossHint} onClick={() => reviewLater(conv.id, run.id, task.id, 'cross')}>
              {t.board.later.cross}
            </button>
          )}
          <button disabled={busy} title={t.board.later.managerHint} onClick={() => reviewLater(conv.id, run.id, task.id, 'manager')}>
            {t.board.later.manager}
          </button>
        </div>
      )}
    </div>
  )
}
