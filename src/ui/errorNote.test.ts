import { describe, expect, it } from 'vitest'
import { cardError } from './format'
import { usageLimitNote } from './ErrorNote'

describe('契約の利用枠の上限の、枠と戻る時刻の表示', () => {
  it('エンジンが入れた枠の種類と時刻を読んで、文にする', () => {
    const note = usageLimitNote("agent_usage_limit[claude] five_hour 1795258800: You've hit your session limit")
    expect(note).toBeDefined()
    expect(note).toContain('5時間の枠')
  })

  it('知らない枠の種類は、「契約の枠」と出す', () => {
    expect(usageLimitNote('agent_usage_limit[claude] something_new 1795258800: limit')).toContain('契約の枠')
  })

  it('戻る時刻が分からないとき（0）と、形が違うときは、出さない', () => {
    expect(usageLimitNote('agent_usage_limit[codex] unknown 0: usage limit reached')).toBeUndefined()
    expect(usageLimitNote('agent_timeout')).toBeUndefined()
    expect(usageLimitNote(undefined)).toBeUndefined()
  })
})

describe('作業のカードの、中止の理由', () => {
  it('エージェントのエラーは、分類の名前を出さず、やさしい言葉の原因だけにする。ほかのエラーは、そのまま', () => {
    const login = cardError('agent_not_logged_in[codex]: Not logged in')
    expect(login).not.toContain('agent_not_logged_in')
    expect(login).toContain('ログインしていない')
    expect(cardError('agent_timeout')).not.toContain('agent_timeout')
    expect(cardError('HTTP 400: bad request')).toBe('HTTP 400: bad request')
  })
})
