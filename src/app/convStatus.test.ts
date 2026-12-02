import { describe, expect, it } from 'vitest'
import { convStatus, inboxItems, waitReason } from './convStatus'
import type { Conversation, RunRecord } from './types'

// 0.6.37：左の会話の一覧の印

const run = (status: RunRecord['status'], extra: Partial<RunRecord> = {}): RunRecord => ({ id: 'r', mode: 'single', status, startedAt: 0, plannedCalls: { min: 1, max: 1 }, ...extra }) as RunRecord
const conv = (runs: RunRecord[], extra: Partial<Conversation> = {}): Conversation => ({ id: 'c', title: 't', runs, entries: [], seats: [], ...extra }) as unknown as Conversation

describe('会話の一覧の印（0.6.37）', () => {
  it('動いている・答えを待っている', () => {
    expect(convStatus(conv([run('running')]), 0)).toBe('working')
    expect(convStatus(conv([run('awaiting_approval')]), 0)).toBe('asking')
    expect(convStatus(conv([run('awaiting_decision')]), 0)).toBe('asking')
    // 動いていても、道具の承認・作業の書き直しの承認を待っていれば、答えを待っているほうを出す
    expect(convStatus(conv([run('running')], { approvals: [{} as never] }), 0)).toBe('asking')
    expect(convStatus(conv([run('running', { amendAsk: { id: 'a', tasks: [] } })]), 0)).toBe('asking')
    expect(convStatus(conv([run('completed', { endedAt: 5 })], { askIntegrate: { runId: 'r', text: 'x' } }), 10)).toBe('asking')
  })

  it('終わった・失敗した：見たあとに終わったものだけ。人が止めたものと、何も無い会話には付けない', () => {
    expect(convStatus(conv([run('completed', { endedAt: 20 })]), 10)).toBe('done')
    expect(convStatus(conv([run('completed', { endedAt: 5 })]), 10)).toBeNull()
    expect(convStatus(conv([run('failed', { endedAt: 20 })]), 10)).toBe('failed')
    expect(convStatus(conv([run('budget_exceeded', { endedAt: 20 })]), 10)).toBe('failed')
    expect(convStatus(conv([run('stopped', { endedAt: 20 })]), 10)).toBeNull()
    expect(convStatus(conv([]), 0)).toBeNull()
  })
})

describe('あなたを待っているもの（0.6.42）', () => {
  const pr = (extra: Record<string, unknown> = {}) => ({ serverId: 's', owner: 'o', repo: 'r', branch: 'b', base: 'main', head: 'h', pushes: 1, ci: 'failure', checks: [], comments: [], state: 'open', ...extra }) as never

  it('待っている訳', () => {
    expect(waitReason(conv([run('awaiting_approval')]))).toBe('plan')
    expect(waitReason(conv([run('awaiting_decision')]))).toBe('decision')
    expect(waitReason(conv([run('interrupted')]))).toBe('interrupted')
    expect(waitReason(conv([run('running', { amendAsk: { id: 'a', tasks: [] } })]))).toBe('amend')
    expect(waitReason(conv([run('running')], { approvals: [{} as never] }))).toBe('tool')
    expect(waitReason(conv([run('completed')], { askIntegrate: { runId: 'r', text: 'x' } }))).toBe('integrate')
    expect(waitReason(conv([run('completed')]))).toBeNull()
  })

  it('PR の CI の失敗：開いていて、誰も直していないときだけ。動いているあいだは待っていない', () => {
    expect(waitReason(conv([run('completed', { pr: pr() })]))).toBe('ci')
    expect(convStatus(conv([run('completed', { pr: pr(), endedAt: 1 })]), 10)).toBe('asking')
    // 直してもらって、まだ送り直していない：送るのは人
    expect(waitReason(conv([run('completed', { pr: pr({ fixing: true }) })]))).toBe('push')
    expect(waitReason(conv([run('running', { pr: pr({ fixing: true }) })]))).toBeNull()
    expect(waitReason(conv([run('completed', { pr: pr({ busy: true }) })]))).toBeNull()
    expect(waitReason(conv([run('completed', { pr: pr({ state: 'merged' }) })]))).toBeNull()
    expect(waitReason(conv([run('completed', { pr: pr({ ci: 'success' }) })]))).toBeNull()
    expect(waitReason(conv([run('completed', { pr: pr() }), { ...run('running'), id: 'r2' }]))).toBeNull()
    expect(convStatus(conv([run('completed', { pr: pr() }), { ...run('running'), id: 'r2' }]), 0)).toBe('working')
  })

  it('集める：答えを待っているものを先に、止まったもの（まだ見ていない）をあとに。終わっただけのものは入れない', () => {
    const a = conv([run('awaiting_approval')], { id: 'a', updatedAt: 1 })
    const b = conv([run('failed', { endedAt: 20 })], { id: 'b', updatedAt: 9 })
    const c = conv([run('completed', { endedAt: 20 })], { id: 'c', updatedAt: 5 })
    const d = conv([run('completed', { pr: pr() })], { id: 'd', updatedAt: 3 })
    const items = inboxItems([a, b, c, d], () => 10)
    expect(items.map((i) => [i.conv.id, i.kind, i.reason])).toEqual([
      ['d', 'asking', 'ci'],
      ['a', 'asking', 'plan'],
      ['b', 'failed', undefined],
    ])
    // 見たあとなら、止まったものは入れない
    expect(inboxItems([b], () => 30)).toEqual([])
  })
})
