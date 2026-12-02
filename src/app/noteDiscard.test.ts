import { describe, expect, it } from 'vitest'
import { createMockProvider, DISCARDED_RUN_MARK, type ChatRequest } from '../engine'
import { devAgents } from '../platform/devAgents'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore } from './core'
import type { Conversation, RunRecord } from './types'

// 0.6.1（ISSUES 241）：捨てた実行で、マネージャーがノートに書いた決めごとは、ノートから外れる。
// 人の行は残る。その実行のあいだに人が書いた行には、印が付く（本物の AI は呼ばない）

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 800; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const sys = (req: ChatRequest): string => req.messages[0].content
const PLAN = JSON.stringify({
  tasks: [{ id: 't1', seat: '実装係', instruction: '画面を作る', doneCriteria: ['テストが通る', '差分が、指示のとおり', '余計な変更が無い'], dependsOn: [] }],
})

async function rig(noteFor: (n: number) => Record<string, string>) {
  let written = 0
  const mock = createMockProvider({
    delayMs: 1,
    respond: (req) => ({
      text: sys(req).includes('タスクに分け')
        ? PLAN
        : sys(req).includes('「作業ノート」を')
          ? JSON.stringify(noteFor(++written))
          : sys(req).includes('"findings"')
            ? '{"findings":[],"summary":"問題ありません"}'
            : sys(req).includes('"criteria"')
              ? JSON.stringify({ criteria: [1, 2, 3].map((index) => ({ index, met: true, evidence: 'ok' })), issues: [], summary: 'ok' })
              : '最終報告です',
      costUsd: 0.001,
    }),
  })
  const dev = devAgents({ delayMs: 1, registered: ['codex'] })
  const core = createCore(
    {
      provider: (id) => (id === 'mock' ? mock : undefined),
      // 0.6.13：人が押す取り込みの流れを試すので、自動の取り込みは切る
      storage: memoryStorage({ settings: { autoIntegrate: false } }),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      agents: dev.platform,
      workspace: dev.workspace,
    },
    () => undefined,
  )
  await core.init()
  const conv = (): Conversation => core.getState().conversations[0]
  await until(() => core.getState().models.agent?.status === 'ready', 'agent list')
  const convId = conv().id
  core.handle({ type: 'seat_update', convId, seatId: conv().seats[0].id, patch: { name: 'マネージャー', providerId: 'mock', modelId: 'mock/model' } })
  core.handle({ type: 'seat_add', convId })
  const [m, worker] = conv().seats
  core.handle({ type: 'seat_update', convId, seatId: worker.id, patch: { name: '実装係', providerId: 'agent', modelId: 'codex' } })
  core.handle({ type: 'mode_set', convId, change: { roles: 'manager', parallel: true, managerSeatId: m.id } })
  dev.setWorkspace(convId, { path: '/repo', git: true })
  core.handle({ type: 'workspace_sync', convId })
  await until(() => !!conv().workspace, 'workspace')
  const run = (): RunRecord => conv().runs[conv().runs.length - 1]
  const runOnce = async (text: string): Promise<void> => {
    const before = conv().runs.length
    core.handle({ type: 'send', convId, text })
    await until(() => conv().runs.length > before && run().status === 'awaiting_approval', 'plan')
    core.handle({ type: 'plan_approve', convId })
    await until(() => run().status === 'completed' && !!run().noteWritten, 'done')
  }
  return { core, conv, run, convId, runOnce }
}

describe('捨てた実行のノート（アプリの流れ）', () => {
  it('捨てると、その実行の決めごとが外れ、前の実行の決めごとが戻る。人の行は、印を付けて残る', async () => {
    const r = await rig((n) =>
      n === 1
        ? { decisions: '- 色は青', progress: '- 1回目：画面を作った', artifacts: '' }
        : { decisions: '- 色は赤（捨てる実行で決めた）', progress: '- 1回目：画面を作った\n- 2回目：色を変えた', artifacts: '' },
    )
    // 1回目：取り込む
    await r.runOnce('画面を作って')
    r.core.handle({ type: 'agent_integrate', convId: r.convId, runId: r.run().id })
    await until(() => r.run().integration?.status === 'merged', 'merged')
    expect(r.conv().note?.decisions).toBe('- 色は青')

    // 2回目：実行のあいだに、人がノートに書き、最後に捨てる
    await r.runOnce('色を変えて')
    expect(r.conv().note?.decisions).toContain('色は赤')
    r.core.handle({ type: 'note_edit', convId: r.convId, section: 'decisions', text: `${r.conv().note!.decisions}\n- 人：ボタンは丸く` })
    r.core.handle({ type: 'agent_discard', convId: r.convId, runId: r.run().id })
    await until(() => r.run().integration?.status === 'discarded', 'discard')

    const note = r.conv().note!
    expect(note.decisions).not.toContain('色は赤')
    expect(note.decisions).toContain('- 色は青')
    expect(note.decisions).toContain(`- ${DISCARDED_RUN_MARK}人：ボタンは丸く`)
    expect(note.progress).not.toContain('2回目')
  })
})
