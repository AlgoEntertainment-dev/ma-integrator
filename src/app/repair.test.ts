import { describe, expect, it } from 'vitest'
import { repairConversation } from './repair'

// 0.6.8（A4・ISSUES 297）：形が壊れた会話のファイルを、読めるところだけ使える形に整える

describe('壊れた会話を整える', () => {
  it('足りない数は 0、足りない文字は空、足りない一覧は空にする', () => {
    const c = repairConversation({ id: 'c1', entries: [{ id: 'e1', usage: {}, costUsd: 'x', content: 42 }], runs: [{ id: 'r1', plannedCalls: null }] }, 1)!
    expect(c).toMatchObject({ id: 'c1', title: '新しい会話', createdAt: 0, updatedAt: 0, seats: [], budgetUsd: 1 })
    expect(c.mode.roles).toBe('off')
    expect(c.entries[0]).toMatchObject({ runId: '', seatId: null, speakerName: '', kind: 'message', status: 'done', content: '42', createdAt: 0 })
    expect(c.entries[0].usage).toEqual({ promptTokens: 0, completionTokens: 0 })
    expect('costUsd' in c.entries[0]).toBe(false)
    expect(c.runs[0]).toMatchObject({ mode: 'single', status: 'failed', startedAt: 0, plannedCalls: { min: 0, max: 0 } })
  })

  it('id の無いもの（会話・発言・実行・席）は外す。ほかは残す', () => {
    expect(repairConversation({ title: 'x' }, 1)).toBeNull()
    expect(repairConversation(null, 1)).toBeNull()
    expect(repairConversation([], 1)).toBeNull()
    const c = repairConversation({ id: 'c', seats: [{ name: 'no id' }, { id: 's1' }], entries: [null, 'x', { id: 'e' }], runs: 'oops' }, 1)!
    expect(c.seats.map((s) => s.id)).toEqual(['s1'])
    expect(c.seats[0]).toMatchObject({ name: '', providerId: '', modelId: '' })
    expect(c.entries.map((e) => e.id)).toEqual(['e'])
    expect(c.runs).toEqual([])
  })

  it('形の違う、あってもなくてもよい欄は外す（画面が、そのまま使えるように）', () => {
    const c = repairConversation(
      {
        id: 'c',
        docs: 'nope',
        images: [{ id: 'i1' }, { id: 'i2', file: { id: 'f' } }],
        workspace: { git: true },
        note: 3,
        entries: [{ id: 'e', tools: [{ id: 't' }, { name: 'no id' }], agent: { files: 'x' }, shots: [1, 'a.png'], sources: [{ url: 1 }, { url: 'https://a.example' }] }],
      },
      1,
    )!
    expect('docs' in c).toBe(false)
    expect(c.images!.map((i) => i.id)).toEqual(['i2'])
    expect('workspace' in c).toBe(false)
    expect('note' in c).toBe(false)
    const e = c.entries[0]
    expect(e.tools).toEqual([{ id: 't', name: '', title: '', group: '', input: '' }])
    expect(e.agent).toMatchObject({ files: [], additions: 0, deletions: 0, kind: '', branch: '' })
    expect(e.shots).toEqual(['a.png'])
    expect(e.sources).toEqual([{ url: 'https://a.example' }])
  })

  it('壊れていない会話は、中身が変わらない', () => {
    const good = {
      id: 'c',
      title: 't',
      createdAt: 1,
      updatedAt: 2,
      seats: [{ id: 's', name: 'A', providerId: 'p', modelId: 'm' }],
      mode: { parallel: false, debate: false, roles: 'off', rounds: 2, summarizerSeatId: null, managerSeatId: null, maxRejects: 2 },
      budgetUsd: 0.5,
      entries: [{ id: 'e', runId: 'r', seatId: 's', speakerName: 'A', kind: 'message', status: 'done', content: 'hi', createdAt: 1, usage: { promptTokens: 3, completionTokens: 4, cacheReadTokens: 1 }, costUsd: 0.01 }],
      runs: [{ id: 'r', mode: 'single', status: 'completed', startedAt: 1, plannedCalls: { min: 1, max: 1 }, endedAt: 2 }],
    }
    expect(repairConversation(JSON.parse(JSON.stringify(good)), 1)).toEqual(good)
  })
})
