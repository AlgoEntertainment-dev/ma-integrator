import { describe, expect, it } from 'vitest'
import { firstCliSeat, pristineFirstConversation } from './firstSeat'
import type { Conversation } from './types'

// 0.6.1（ISSUES 246）：初めて使うとき、ログインしてある契約の CLI を、最初の席にする

const conv = (patch: Partial<Conversation> = {}): Conversation =>
  ({
    id: 'c1',
    title: '新しい会話',
    createdAt: 1,
    updatedAt: 1,
    seats: [{ id: 's1', name: '席1', providerId: '', modelId: '' }],
    mode: { kind: 'single' },
    entries: [],
    runs: [],
    ...patch,
  }) as unknown as Conversation

describe('最初の席（ISSUES 246）', () => {
  it('ログインしてある CLI だけを選ぶ。0.6.51：契約のログイン（定額）と分かるものだけ', () => {
    // API キーでログインしてある CLI（従量）と、OpenCode（キーで動くこともある。定額と言い切れない）は、自動では選ばない
    expect(
      firstCliSeat([
        { kind: 'claude', loggedIn: false, method: null },
        { kind: 'codex', loggedIn: true, method: 'key' },
        { kind: 'opencode', loggedIn: true, method: 'subscription' },
      ]),
    ).toBeUndefined()
    expect(
      firstCliSeat([
        { kind: 'claude', loggedIn: true, method: 'key' },
        { kind: 'codex', loggedIn: true, method: 'subscription' },
      ]),
    ).toBe('codex')
    // ログインの種類が分からないものも、選ばない
    expect(firstCliSeat([{ kind: 'codex', loggedIn: true, method: null }])).toBeUndefined()
    expect(
      firstCliSeat([
        { kind: 'codex', loggedIn: true, method: 'subscription' },
        { kind: 'claude', loggedIn: true, method: 'subscription' },
      ]),
    ).toBe('claude')
  })

  it('ログインが分からない・無いときは、選ばない（今のまま）', () => {
    expect(firstCliSeat([{ kind: 'claude', loggedIn: null, method: null }])).toBeUndefined()
    expect(firstCliSeat([])).toBeUndefined()
  })

  it('まだ何も決めていない、最初の会話だけを変える', () => {
    expect(pristineFirstConversation([conv()], {})).toBeDefined()
    expect(pristineFirstConversation([conv()], { lastSeat: { providerId: 'openai', modelId: 'gpt' } } as never)).toBeUndefined()
    expect(pristineFirstConversation([conv(), conv({ id: 'c2' })], {})).toBeUndefined()
    expect(pristineFirstConversation([conv({ entries: [{}] as never })], {})).toBeUndefined()
    expect(pristineFirstConversation([conv({ seats: [{ id: 's1', name: '席1', providerId: 'openai', modelId: 'gpt-x' }] as never })], {})).toBeUndefined()
  })
})
