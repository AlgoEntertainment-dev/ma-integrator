import { applyEvent, type CoreCommand, type CoreEvent, type CoreState } from '../app/protocol'
import { agentSeatBlocker, sendBlocker } from '../app/selectors'
import type { Conversation, ModelsState, RunRecord } from '../app/types'
import { AGENT_LABEL, AGENT_PROVIDER_ID, isAgentSeat, isRunOpen } from '../engine'
import type { BenchArm, BenchConfig } from './config'
import type { RunSpec } from './matrix'

// 比較検証の、1回ぶんの実行を、エンジンに頼む（画面の代わりに、コマンドを送って、イベントを読む）。
// ここは、エンジンとのやり取りだけ。作業フォルダの用意と、採点は、別（batch.ts と、Node の側）。
//
// 守ること：
// - 送るコマンドは、画面と同じ取り決めのものだけ。エージェントを起動するのは、エンジンの奥（Rust 側）だけ
// - 計画の承認を、自動でするのは、この使い捨ての会話だけ
// - 成果は、取り込まない（agent_integrate は、送らない）。ブランチに残して、作業用のコピーだけ片付ける（agent_keep）

/** エンジンとの通り道。本物（サーバー版を、画面なしで動かしたもの）と、疑似（同じ場所で動くコア＋モック）の、2通りがある */
export interface EngineDriver {
  /** エンジンの名前と版 */
  info(): { name: string; version: string }
  send(command: CoreCommand): void
  /** 頼みごと（作業場所を名前で選ぶ、登録してあるエージェントを見る、など）。断られたら、例外 */
  request<T = unknown>(op: string, args?: Record<string, unknown>): Promise<T>
  onEvent(listener: (event: CoreEvent) => void): void
  /** エンジンが、途中で止まったときに知らせる（理由） */
  onClosed?(listener: (reason: string) => void): void
  /** エンジンを止める（動いているエージェントも、止まる） */
  close(): Promise<void>
}

/** 登録してあるエージェント（版を、結果に書く） */
export interface AgentVersion {
  kind: string
  version: string
  isolated: boolean
}

/** 席の割り当て：その組み合わせで、どの席に、だれが座るか */
export interface SeatPlan {
  name: string
  providerId: string
  modelId: string
  /** writer＝書き手のエージェント／reviewer＝レビューと確認をする席／manager＝計画と確認をする席／cross＝「別の会社のレビュー」の席 */
  part: 'writer' | 'reviewer' | 'manager' | 'cross'
}

export function seatsFor(arm: BenchArm): SeatPlan[] {
  const writer: SeatPlan = { name: '作業者', providerId: AGENT_PROVIDER_ID, modelId: arm.writer, part: 'writer' }
  if (arm.plan === 'fixed') {
    if (arm.solo || !arm.reviewer) return [writer]
    return [{ name: 'レビュー担当', providerId: arm.reviewer.provider, modelId: arm.reviewer.model, part: 'reviewer' }, writer]
  }
  return [
    { name: 'マネージャー', providerId: arm.manager?.provider ?? '', modelId: arm.manager?.model ?? '', part: 'manager' },
    writer,
    ...(arm.reviewer ? [{ name: 'レビュー係', providerId: arm.reviewer.provider, modelId: arm.reviewer.model, part: 'cross' as const }] : []),
  ]
}

export interface SessionTiming {
  /** エンジンの最初の状態を待つ長さ */
  readyMs: number
  /** 1つの操作（席の変更など）が反映されるのを待つ長さ */
  stepMs: number
  /** 実行が始まるのを待つ長さ */
  startMs: number
  /** 計画を承認したあと、動き出すのを待つ長さ */
  approvalMs: number
  /** 作業用のコピーの片付けを待つ長さ */
  keepMs: number
  /** 変化が無いときに、見直す間隔 */
  pollMs: number
  /** 1回の実行を、待つ長さの上限（省くと、作業の時間の上限から決める） */
  guardMs?: number
}

export const SESSION_TIMING: SessionTiming = { readyMs: 120_000, stepMs: 30_000, startMs: 30_000, approvalMs: 30_000, keepMs: 120_000, pollMs: 1000 }

export interface SessionInput {
  spec: RunSpec
  config: BenchConfig
  /** 指示の文章（どの組み合わせにも、同じもの） */
  instruction: string
  /** エンジンの設定での、作業場所の名前 */
  workspace: string
  /** ここまでの費用（トークン数×単価）。1回の上限を超えたら、止める。分からなければ null */
  costSoFar?(conv: Conversation, run: RunRecord, context: { agents: AgentVersion[]; models: Record<string, ModelsState> }): number | null
  timing?: Partial<SessionTiming>
  now?(): number
}

export interface SessionCapture {
  conversation?: Conversation
  run?: RunRecord
  agents: AgentVersion[]
  engine: { name: string; version: string }
  /** エンジンが持っているモデル一覧（単価を引くのに使う） */
  models: Record<string, ModelsState>
  /** 人の判断が要った回数（確認の結果を読めなかった作業の数） */
  interventions: number
  /** 計画を、自動で承認した回数 */
  autoApprovals: number
  /** 1回の費用の上限を超えたので、止めた */
  capStopped: boolean
  /** 待ちきれずに、止めた */
  timedOut: boolean
  error?: { kind: string; detail?: string }
  /** 動かせなかった（準備の問題。直したあと、もう一度動かす） */
  harnessError: boolean
}

/**
 * 準備の問題を表す失敗か：キーが無い・キーが通らない・残高が無い・モデルの名前が違う・エージェントが登録されていない・同意が無い、など。
 * その組み合わせの出来とは関係が無いので、済んだ実行には数えず、直したあとに、もう一度動かす
 */
export function isSetupError(text: string | undefined): boolean {
  if (!text) return false
  return (
    /^(agent_key_required|agent_key_wsl_unsupported|agent_not_registered|agent_needs_consent|agent_admin_refused|agent_not_logged_in|agent_unavailable|agent_spawn_failed|agent_unsafe_mode|agent_wsl_unavailable|agent_bad_command|workspace_|provider_not_configured|license_|plan_required)/.test(text) ||
    /^HTTP (401|402|403|404)\b/.test(text) ||
    /insufficient_quota|credit balance|model_not_found/i.test(text)
  )
}

class SessionError extends Error {
  readonly kind: string
  readonly detail?: string
  constructor(kind: string, detail?: string) {
    super(detail ? `${kind}: ${detail}` : kind)
    this.kind = kind
    this.detail = detail
  }
}

/** エンジンの状態の写しを持ち、変わるのを待てるようにする */
function mirrorOf(driver: EngineDriver, now: () => number) {
  let state: CoreState | null = null
  let closed: string | null = null
  const waiters = new Set<() => void>()
  const wake = (): void => {
    for (const w of [...waiters]) w()
  }
  driver.onEvent((event) => {
    if (event.type === 'snapshot') state = event.state
    else if (state) state = applyEvent(state, event)
    wake()
  })
  driver.onClosed?.((reason) => {
    closed = reason || 'engine_closed'
    wake()
  })
  /** 次の変化か、ms の経過まで待つ */
  const changed = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        waiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      waiters.add(done)
    })
  return {
    state: (): CoreState | null => state,
    closed: (): string | null => closed,
    changed,
    /** 条件に合う値が取れるまで待つ。時間切れと、エンジンが止まったときは、例外 */
    async until<T>(pick: (s: CoreState) => T | undefined | null | false, ms: number, label: string): Promise<T> {
      const deadline = now() + ms
      for (;;) {
        const value = state ? pick(state) : undefined
        if (value) return value
        if (closed) throw new SessionError('engine_closed', closed)
        const left = deadline - now()
        if (left <= 0) throw new SessionError('timeout', label)
        await changed(Math.min(left, 500))
      }
    },
  }
}

const newId = (): string => globalThis.crypto.randomUUID()

/** その実行で、最初に見つかる失敗の文面（実行そのもの・作業ボード・発言の順に見る） */
function firstError(conv: Conversation, run: RunRecord): string | undefined {
  if (run.error) return run.error
  const task = run.board?.find((s) => s.error)
  if (task?.error) return task.error
  return conv.entries.find((e) => e.runId === run.id && e.status === 'error' && e.error)?.error
}

/**
 * 1回ぶんの実行を、エンジンに頼んで、終わるまで見届ける。
 * 終わったあとの会話と実行の記録を返す（採点は、しない）。例外は、投げない（動かせなかったときは、error に理由が入る）
 */
export async function runSession(driver: EngineDriver, input: SessionInput): Promise<SessionCapture> {
  const { spec, config } = input
  const { arm } = spec
  const now = input.now ?? (() => Date.now())
  const timing: SessionTiming = { ...SESSION_TIMING, ...input.timing }
  const mirror = mirrorOf(driver, now)
  const capture: SessionCapture = { agents: [], engine: driver.info(), models: {}, interventions: 0, autoApprovals: 0, capStopped: false, timedOut: false, harnessError: false }
  const convId = newId()
  const conv = (): Conversation | undefined => mirror.state()?.conversations.find((c) => c.id === convId)
  let runId: string | undefined
  const run = (): RunRecord | undefined => conv()?.runs.find((r) => r.id === runId)

  try {
    driver.send({ type: 'hello' })
    await mirror.until((s) => s, timing.readyMs, 'エンジンの最初の状態')

    // どの組み合わせも、同じ上限で動かす（時間・回数。エージェントは、1つずつ）
    const { limits } = config
    driver.send({ type: 'settings_update', patch: { agentTimeLimitMin: limits.timeLimitMin, agentMaxTurns: limits.maxTurns, agentMaxParallel: 1, ...(limits.maxOutputTokens ? { maxOutputTokens: limits.maxOutputTokens } : {}) } })
    await mirror.until((s) => s.settings.agentTimeLimitMin === limits.timeLimitMin && s.settings.agentMaxTurns === limits.maxTurns && s.settings.agentMaxParallel === 1, timing.stepMs, '上限の設定')

    capture.agents = (await driver.request<AgentVersion[]>('agent_list')).map(({ kind, version, isolated }) => ({ kind, version, isolated: isolated === true }))
    if (!capture.agents.some((a) => a.kind === arm.writer)) throw new SessionError('agent_not_registered', `${AGENT_LABEL[arm.writer]} が、エンジンに登録されていません（このマシンに入っているか、確かめてください）`)

    // 使い捨ての会話を作り、使い捨ての作業フォルダを、名前で選ぶ
    driver.send({ type: 'conversation_new', id: convId })
    await mirror.until(() => conv(), timing.stepMs, '会話の作成')
    try {
      await driver.request('workspace_choose', { convId, name: input.workspace })
    } catch (err) {
      throw new SessionError('workspace_failed', err instanceof Error ? err.message : String(err))
    }
    await mirror.until(() => conv()?.workspace?.git === true, timing.stepMs, '作業場所（git のリポジトリ）の選択')

    // 席を、その組み合わせのものにする
    const plans = seatsFor(arm)
    for (let i = 1; i < plans.length; i++) driver.send({ type: 'seat_add', convId })
    const seats = await mirror.until(() => (conv()?.seats.length === plans.length ? conv()!.seats : undefined), timing.stepMs, '席の追加')
    plans.forEach((plan, i) => driver.send({ type: 'seat_update', convId, seatId: seats[i].id, patch: { name: plan.name, providerId: plan.providerId, modelId: plan.modelId, role: '', webSearch: false } }))
    const seatOf = (part: SeatPlan['part']): string | null => seats[plans.findIndex((p) => p.part === part)]?.id ?? null
    const managerSeatId = seatOf('reviewer') ?? seatOf('manager')
    if (managerSeatId) driver.send({ type: 'mode_set', convId, change: { roles: 'manager', parallel: false, managerSeatId, reviewerSeatId: seatOf('cross'), maxRejects: limits.maxRejects } })
    // 1回の費用の上限は、会話の予算として渡す（エンジンの、いつもの予算の仕組みが効く）
    driver.send({ type: 'budget_set', convId, budgetUsd: config.cost.perRunUsd })
    await mirror.until(
      () => {
        const c = conv()
        if (!c || c.budgetUsd !== config.cost.perRunUsd) return false
        if (managerSeatId && (c.mode.roles !== 'manager' || c.mode.managerSeatId !== managerSeatId || c.mode.maxRejects !== limits.maxRejects)) return false
        return plans.every((plan, i) => c.seats[i]?.providerId === plan.providerId && c.seats[i]?.modelId === plan.modelId && c.seats[i]?.name === plan.name)
      },
      timing.stepMs,
      '席とモードの設定',
    )
    // 登録してあるエージェントの一覧が、エンジンに届くまで待つ
    await mirror.until((s) => s.models[AGENT_PROVIDER_ID]?.status === 'ready' || s.models[AGENT_PROVIDER_ID]?.status === 'error', timing.stepMs, 'エージェントの一覧')

    // 始める
    driver.send({ type: 'bench_start', convId, text: input.instruction, plan: arm.plan, solo: arm.solo })
    try {
      runId = (await mirror.until(() => conv()?.runs.find((r) => r.bench), timing.startMs, '実行の開始')).id
    } catch (err) {
      if (err instanceof SessionError && err.kind === 'engine_closed') throw err
      // 始まらなかった理由を、画面と同じ判定で調べる
      const state = mirror.state()
      const c = conv()
      // エージェントだけの組み合わせでは、エージェントを動かせるか（作業場所・登録・同意）だけを見る
      const why = !state || !c ? null : arm.solo ? agentSeatBlocker(c, c.seats.filter(isAgentSeat), state.models) : sendBlocker(c, state.keys, state.models)
      throw new SessionError('not_started', why ?? '実行を、始められませんでした（席・作業場所・エージェントの登録を、確かめてください）')
    }

    // 終わるまで見届ける
    const startedAt = now()
    const guardMs = timing.guardMs ?? limits.timeLimitMin * 60_000 * (limits.maxRejects + 1) * (arm.plan === 'manager' ? 4 : 1) + 15 * 60_000
    let approvedRev: number | undefined
    let approvedAt = 0
    let cancelled = false
    const decided = new Set<string>()
    for (;;) {
      const closed = mirror.closed()
      if (closed) throw new SessionError('engine_closed', closed)
      const c = conv()
      const r = run()
      if (!c || !r) throw new SessionError('run_lost', '実行の記録が、見つからなくなりました')
      if (!isRunOpen(r.status)) break
      if (r.status === 'awaiting_approval' && !cancelled) {
        // 計画の承認を、自動でする（この使い捨ての会話だけ）
        const rev = r.planRev ?? 0
        if (approvedRev !== rev) {
          approvedRev = rev
          approvedAt = now()
          capture.autoApprovals++
          driver.send({ type: 'plan_approve', convId })
        } else if (now() - approvedAt > timing.approvalMs) {
          // 承認しても動き出さない（計画が、実行できる形でない）
          cancelled = true
          capture.error = { kind: 'plan_not_runnable', detail: 'マネージャーの計画を、承認しても、実行が始まりませんでした' }
          driver.send({ type: 'run_cancel', convId })
        }
      } else if (r.status === 'awaiting_decision' && !cancelled) {
        // 人の判断が要る場面（確認の結果を、読み取れなかった）。介入として数えて、設定のとおりにする
        for (const task of r.board ?? []) {
          const key = `${task.taskId}:${task.attempts}`
          if (task.status !== 'unverified' || decided.has(key)) continue
          decided.add(key)
          capture.interventions++
          if (config.decisions === 'accept') driver.send({ type: 'task_decide', convId, taskId: task.taskId, decision: 'accept' })
        }
        if (config.decisions === 'stop') {
          cancelled = true
          capture.error = { kind: 'needs_decision', detail: '確認の結果を読み取れず、人の判断が要る場面で、やめました（設定の decisions が stop）' }
          driver.send({ type: 'run_cancel', convId })
        }
      }
      if (r.status === 'running') {
        const spent = input.costSoFar?.(c, r, { agents: capture.agents, models: mirror.state()?.models ?? {} }) ?? null
        if (!capture.capStopped && spent !== null && spent > config.cost.perRunUsd) {
          capture.capStopped = true
          driver.send({ type: 'stop', convId })
        }
        if (!capture.timedOut && now() - startedAt > guardMs) {
          capture.timedOut = true
          driver.send({ type: 'stop', convId })
        }
      }
      await mirror.changed(timing.pollMs)
    }

    // 成果は、取り込まない。ブランチに残して、作業用のコピーだけ片付ける
    if (run()?.integration?.status === 'pending') {
      driver.send({ type: 'agent_keep', convId, runId: runId! })
      await mirror.until(() => run()?.integration?.status !== 'pending', timing.keepMs, '作業用のコピーの片付け').catch(() => undefined)
    }
    const finished = run()!
    const text = firstError(conv()!, finished)
    if (finished.status !== 'completed' && !capture.error) {
      capture.error = { kind: capture.capStopped ? 'cost_cap' : capture.timedOut ? 'run_timeout' : finished.status, ...(text ? { detail: text } : {}) }
    }
    // 最後まで行かなかった理由が、準備の問題（キー・登録・同意など）なら、動かせなかったこととして扱う
    capture.harnessError = finished.status !== 'completed' && isSetupError(text)
  } catch (err) {
    const known = err instanceof SessionError ? err : new SessionError('harness_error', err instanceof Error ? err.message : String(err))
    capture.error = { kind: known.kind, ...(known.detail ? { detail: known.detail } : {}) }
    capture.harnessError = true
  }
  capture.conversation = conv()
  capture.run = run()
  capture.models = mirror.state()?.models ?? {}
  return capture
}
