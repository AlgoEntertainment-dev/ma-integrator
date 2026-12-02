import { describe, expect, it } from 'vitest'
import type { Entry } from '../engine/types'
import { forStorage, isGoogleGrounded, withoutGrounding } from './grounding'
import type { Conversation } from './types'

const entry = (patch: Partial<Entry>): Entry => ({ id: 'e1', runId: 'r1', seatId: 's1', speakerName: 'A', kind: 'message', status: 'done', content: '答え', createdAt: 1, ...patch })
const conv = (entries: Entry[]): Conversation =>
  ({ id: 'c1', title: 't', createdAt: 1, updatedAt: 1, seats: [], mode: { kind: 'single' }, budgetUsd: 1, entries, runs: [] }) as unknown as Conversation

describe('Google の検索を使った答えの保存（規約）', () => {
  const grounded = entry({ providerId: 'google', searchNotKept: true, sources: [{ url: 'https://a.example.com' }], searchQueries: ['q'], searchSuggestions: '<div>候補</div>' })

  it('PC に書くときは、答えの文章だけを残し、検索の候補・出典・検索の言葉を外す', () => {
    const kept = withoutGrounding(grounded)
    expect(kept.content).toBe('答え')
    expect(kept.sources).toBeUndefined()
    expect(kept.searchQueries).toBeUndefined()
    expect(kept.searchSuggestions).toBeUndefined()
    expect(kept.searchNotKept).toBe(true)
    // 画面に出している元の発言は、変えない（その場では、並べて見せる）
    expect(grounded.sources).toHaveLength(1)
  })

  it('前の版で保存した Google の答え（印が無い）も、見分けて外す', () => {
    const old = entry({ providerId: 'google', sources: [{ url: 'https://b.example.com' }] })
    expect(isGoogleGrounded(old)).toBe(true)
    expect(withoutGrounding(old)).toMatchObject({ searchNotKept: true, content: '答え' })
    expect(withoutGrounding(old).sources).toBeUndefined()
  })

  it('ほかの会社の検索の出典は、そのまま残す（同じ決まりは無い）', () => {
    const openai = entry({ providerId: 'openai', sources: [{ url: 'https://c.example.com' }], searchQueries: ['q'] })
    expect(withoutGrounding(openai)).toBe(openai)
    const c = conv([openai, entry({ id: 'e2' })])
    expect(forStorage(c)).toBe(c)
  })

  it('会話の中に1つでもあれば、外した写しを返す', () => {
    const c = conv([entry({ id: 'e0' }), grounded])
    const saved = forStorage(c)
    expect(saved).not.toBe(c)
    expect(saved.entries[1].searchSuggestions).toBeUndefined()
    expect(saved.entries[0]).toBe(c.entries[0])
    // 外したあとは、もう変わらない
    expect(forStorage(saved)).toBe(saved)
  })
})

describe('書き出し', () => {
  it('Markdown の書き出しには、検索の候補・出典・検索の言葉を入れない（その場の発言からでも）', async () => {
    const { toMarkdown } = await import('../engine')
    const grounded = entry({ providerId: 'google', searchNotKept: true, sources: [{ url: 'https://a.example.com/page' }], searchQueries: ['検索の言葉'], searchSuggestions: '<div>候補の部品</div>' })
    const md = toMarkdown('t', [grounded])
    expect(md).toContain('答え')
    expect(md).not.toContain('a.example.com')
    expect(md).not.toContain('検索の言葉')
    expect(md).not.toContain('候補の部品')
  })
})
