import { describe, expect, it } from 'vitest'
import { createMockProvider, type MockReply } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import { createCore } from './core'
import { DOC_TOOLS, docsInView, docsNote, readForModel, saveDeliverable } from './docs'
import type { Conversation } from './types'
import type { Doc } from '../docs/docs'

// 文書と表の、コアの側。AI の道具（作る・直す・読む）と、人の操作（直す・戻す・消す）。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function setup(replies: (MockReply | string)[] = ['はい。']) {
  let n = 0
  const mock = createMockProvider({ respond: () => replies[Math.min(n++, replies.length - 1)], delayMs: 1 })
  const storage = memoryStorage({})
  const core = createCore(
    { provider: (id) => (id === 'mock' ? mock : undefined), storage, keyReadiness: async () => ({ locked: false, ready: {} }), onKeysChanged: () => undefined, catalog: bundledOnlyCatalog() },
    () => undefined,
  )
  const c = (): Conversation => core.getState().conversations[0]
  const start = async (): Promise<string> => {
    await core.init()
    const convId = c().id
    core.handle({ type: 'seat_update', convId, seatId: c().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    return convId
  }
  const toolResult = (i: number): { content: string; isError?: boolean } => mock.requests[i].messages.at(-1)!.toolResults![0]
  return { core, mock, storage, c, start, toolResult }
}

describe('AI が、文書と表を作る・直す・読む', () => {
  it('作る：承認は、たずねない。会話に入り、発言の記録から開ける。次の呼び出しから、一覧が指示に入る', async () => {
    const s = setup([
      { text: '作ります。', toolCalls: [{ id: 'c1', name: DOC_TOOLS.create, input: { kind: 'doc', title: '旅行の計画', content: '# 旅行の計画\n\n- 1日目：京都' } }] },
      '作りました。',
    ])
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '旅行の計画を文書にして' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    expect(s.c().approvals).toBeUndefined()
    expect(s.c().docs).toHaveLength(1)
    expect(s.c().docs![0]).toMatchObject({ id: 'd1', kind: 'doc', title: '旅行の計画', rev: 1, by: s.c().seats[0].name })
    expect(s.toolResult(1).content).toContain('d1')
    expect(s.c().entries.at(-1)!.tools![0]).toMatchObject({ status: 'done', ref: { kind: 'doc', id: 'd1' } })
    // 道具は、3つとも、いつも見せる。文書ができたあとの送信からは、一覧が、指示に入る
    expect(s.mock.requests[0].tools!.map((t) => t.name)).toEqual([DOC_TOOLS.create, DOC_TOOLS.update, DOC_TOOLS.read])
    expect(s.mock.requests[0].messages[0].content).not.toContain('この会話にある、文書と表')
    s.core.handle({ type: 'send', convId, text: 'ありがとう' })
    await until(() => s.c().runs[1]?.status === 'completed', 'run 2')
    expect(s.mock.requests[2].messages[0].content).toContain('d1（文書）「旅行の計画」')
    // 会話と一緒に、保存される
    await until(() => (s.storage.conversations.get(convId)?.docs?.length ?? 0) === 1, 'save')
  })

  it('直す：全体を入れ替える・一部だけ書き換える。前の版は、履歴に残る。読むと、表は計算した値も返る', async () => {
    const s = setup([
      { text: '', toolCalls: [{ id: 'c1', name: DOC_TOOLS.create, input: { kind: 'sheet', title: '売上', content: '品物,単価,数,小計\nりんご,120,3,=B2*C2\n' } }] },
      { text: '', toolCalls: [{ id: 'c2', name: DOC_TOOLS.update, input: { id: 'd1', find: 'りんご,120', replace: 'りんご,150' } }] },
      { text: '', toolCalls: [{ id: 'c3', name: DOC_TOOLS.read, input: { id: 'd1' } }] },
      { text: '', toolCalls: [{ id: 'c4', name: DOC_TOOLS.update, input: { id: 'd1', find: '無い文字', replace: 'x' } }] },
      { text: '', toolCalls: [{ id: 'c5', name: DOC_TOOLS.update, input: { id: 'd9', content: 'x' } }] },
      '終わりました。',
    ])
    const convId = await s.start()
    s.core.handle({ type: 'send', convId, text: '売上の表を作って、単価を150に直して' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    const doc = s.c().docs![0]
    expect(doc).toMatchObject({ kind: 'sheet', rev: 2, content: '品物,単価,数,小計\nりんご,150,3,=B2*C2\n' })
    expect(doc.history.map((v) => [v.rev, v.content.includes('120')])).toEqual([[1, true]])
    expect(s.toolResult(3).content).toContain('計算した値')
    expect(s.toolResult(3).content).toContain('| りんご | 150 | 3 | 450 |')
    expect(s.toolResult(4)).toMatchObject({ isError: true })
    expect(s.toolResult(4).content).toContain('見つかりません')
    expect(s.toolResult(5)).toMatchObject({ isError: true })
  })

  it('道具の組「文書と表」を外した席には、道具も、一覧も、見せない', async () => {
    const s = setup(['はい。'])
    const convId = await s.start()
    s.core.handle({ type: 'doc_new', convId, kind: 'doc' })
    s.core.handle({ type: 'seat_update', convId, seatId: s.c().seats[0].id, patch: { tools: [] } })
    s.core.handle({ type: 'send', convId, text: 'こんにちは' })
    await until(() => s.c().runs[0]?.status === 'completed', 'run')
    expect(s.mock.requests[0].tools ?? []).toEqual([])
    expect(s.mock.requests[0].messages[0].content ?? '').not.toContain('この会話にある、文書と表')
  })
})

describe('人が、文書と表を直す', () => {
  it('作る・直す・前の版に戻す・消す', async () => {
    const s = setup()
    const convId = await s.start()
    s.core.handle({ type: 'doc_new', convId, kind: 'sheet' })
    s.core.handle({ type: 'doc_new', convId, kind: 'doc' })
    expect(s.c().docs!.map((d) => [d.id, d.kind, d.title])).toEqual([
      ['d1', 'sheet', '新しい表'],
      ['d2', 'doc', '新しい文書'],
    ])
    s.core.handle({ type: 'doc_save', convId, docId: 'd2', content: '# 1つ目', title: 'メモ' })
    s.core.handle({ type: 'doc_save', convId, docId: 'd2', content: '# 2つ目' })
    // 変わらない保存は、版を増やさない
    s.core.handle({ type: 'doc_save', convId, docId: 'd2', content: '# 2つ目' })
    const doc = (): Doc => s.c().docs!.find((d) => d.id === 'd2')!
    expect(doc()).toMatchObject({ rev: 3, title: 'メモ', content: '# 2つ目', by: 'ユーザー' })
    s.core.handle({ type: 'doc_restore', convId, docId: 'd2', rev: 2 })
    expect(doc()).toMatchObject({ rev: 4, content: '# 1つ目' })
    expect(doc().history.map((v) => v.rev)).toEqual([1, 2, 3])
    s.core.handle({ type: 'doc_remove', convId, docId: 'd1' })
    expect(s.c().docs!.map((d) => d.id)).toEqual(['d2'])
    // 知らない番号は、何もしない
    s.core.handle({ type: 'doc_save', convId, docId: 'd9', content: 'x' })
    s.core.handle({ type: 'doc_remove', convId, docId: 'd9' })
    expect(s.c().docs).toHaveLength(1)
  })
})

describe('AI に見せる文', () => {
  const doc: Doc = { id: 'd3', kind: 'sheet', title: '売上', content: 'a,b\n1,=A2*2\n', rev: 2, by: '席1', updatedAt: 1, history: [] }

  it('一覧：無ければ、足さない', () => {
    expect(docsNote(undefined)).toBeUndefined()
    expect(docsNote([])).toBeUndefined()
    expect(docsNote([doc])).toContain('- d3（表）「売上」12字')
  })

  it('読む：表は、式と、計算した値の両方', () => {
    const text = readForModel(doc)
    expect(text).toContain('d3（表）「売上」第2版')
    expect(text).toContain('1,=A2*2')
    expect(text).toContain('| 1 | 2 |')
    expect(readForModel({ ...doc, kind: 'doc', content: '# 本文' })).not.toContain('計算した値')
  })
})

describe('マネージャー型の成果物を、文書として残す', () => {
  it('作業ごとに1つ。やり直したら、新しい版になる。空のものは、残さない', () => {
    const first = saveDeliverable([], { runId: 'r1', taskId: 'T1', title: 'T1：調べる', content: '調べた結果', by: '席2', now: 1 })!
    expect(first[0]).toMatchObject({ id: 'd1', title: 'T1：調べる', source: { runId: 'r1', taskId: 'T1' }, by: '席2' })
    expect(saveDeliverable(first, { runId: 'r1', taskId: 'T1', title: 'T1：調べる', content: '調べた結果', by: '席2', now: 2 })).toBeNull()
    const again = saveDeliverable(first, { runId: 'r1', taskId: 'T1', title: 'T1：調べる', content: '直した結果', by: '席2', now: 3 })!
    expect(again).toHaveLength(1)
    expect(again[0]).toMatchObject({ rev: 2, content: '直した結果' })
    const other = saveDeliverable(again, { runId: 'r1', taskId: 'T2', title: 'T2：まとめる', content: 'まとめ', by: '席3', now: 4 })!
    expect(other.map((d) => d.id)).toEqual(['d1', 'd2'])
    expect(saveDeliverable(other, { runId: 'r1', taskId: 'T3', title: 'x', content: '   ', by: 'a', now: 5 })).toBeNull()
  })

  it('マネージャー型の実行の中では、ほかの実行の成果物を、AI に見せる一覧から外す（ふつうのターンでは、全部を見せる）', () => {
    let docs = saveDeliverable([], { runId: 'r1', taskId: 't1', title: 't1：前の実行', content: '前', by: '席2', now: 1 })!
    docs = saveDeliverable(docs, { runId: 'r2', taskId: 't1', title: 't1：今回の実行', content: '今回', by: '席2', now: 2 })!
    const made = { ...docs[0], id: 'd3', title: '自分で作った文書', source: undefined }
    const conv = { docs: [...docs, made], runs: [{ id: 'r2', mode: 'manager' }, { id: 'r3', mode: 'single' }] } as unknown as Conversation
    expect(docsInView(conv, 'r2')?.map((d) => d.title)).toEqual(['t1：今回の実行', '自分で作った文書'])
    expect(docsInView(conv, 'r3')?.map((d) => d.id)).toEqual(['d1', 'd2', 'd3'])
    expect(docsInView(conv, undefined)?.map((d) => d.id)).toEqual(['d1', 'd2', 'd3'])
  })
})
