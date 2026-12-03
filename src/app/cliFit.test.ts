import { describe, expect, it } from 'vitest'
import { AGENT_PROVIDER_ID, applyModeChange, CLI_PROVIDER_ID, DEFAULT_MODE, type Billing, type Seat } from '../engine'
import { changeFor } from './modeChoice'
import { cliSeatFixes, cliVariant, modelIdFor } from './cliFit'

// 0.6.58：定額（CLI）の席の形（読むだけ／作業者）を、席の役目から決める

const seat = (id: string, providerId: string, modelId: string): Seat => ({ id, name: id, providerId, modelId }) as Seat
const manager = { ...applyModeChange(DEFAULT_MODE, changeFor('manager')), reviewerSeatId: 's3' }

// Claude Code：両方の形が定額。Copilot：読むだけの形だけ。Gemini CLI：作業者の形は API キー
const table: Record<string, Billing> = {
  [`${CLI_PROVIDER_ID}:claude`]: 'plan',
  [`${AGENT_PROVIDER_ID}:claude`]: 'plan',
  [`${CLI_PROVIDER_ID}:copilot`]: 'plan',
  [`${CLI_PROVIDER_ID}:gemini`]: 'plan',
  [`${AGENT_PROVIDER_ID}:gemini`]: 'key',
}
const billingOf = (providerId: string, kind: string): Billing | undefined => table[`${providerId}:${kind}`]
const has = (providerId: string, modelId: string): boolean => providerId === CLI_PROVIDER_ID && modelId === 'claude:sonnet'

describe('CLI の席の形', () => {
  it('作業の役目は作業者の形、ほかは読むだけの形。使えなければ、もう一方', () => {
    expect(cliVariant('claude', true, billingOf, false)).toBe(AGENT_PROVIDER_ID)
    expect(cliVariant('claude', false, billingOf, false)).toBe(CLI_PROVIDER_ID)
    expect(cliVariant('copilot', true, billingOf, false)).toBe(CLI_PROVIDER_ID)
    // 作業者の形しか無い CLI は、作業でない役目では選べない（作業者の形は、作業の役目でしか動かない）
    const agentOnly = (providerId: string, kind: string): Billing | undefined => (providerId === AGENT_PROVIDER_ID && kind === 'codex' ? 'plan' : undefined)
    expect(cliVariant('codex', false, agentOnly, false)).toBeUndefined()
    expect(cliVariant('codex', true, agentOnly, false)).toBe(AGENT_PROVIDER_ID)
  })

  it('お金：定額の欄では、API キーの形を選ばない（従量の欄では、API キーの形だけ）', () => {
    expect(cliVariant('gemini', true, billingOf, false)).toBe(CLI_PROVIDER_ID)
    expect(cliVariant('gemini', true, billingOf, true)).toBe(AGENT_PROVIDER_ID)
    expect(cliVariant('claude', true, billingOf, true)).toBeUndefined()
  })

  it('役目と形が合わない席を、合う形に替える（モデルは、新しい形に無ければ CLI の種類だけ）', () => {
    const seats = [seat('s1', AGENT_PROVIDER_ID, 'claude'), seat('s2', CLI_PROVIDER_ID, 'claude:sonnet'), seat('s3', AGENT_PROVIDER_ID, 'claude'), seat('s4', CLI_PROVIDER_ID, 'gemini')]
    // s1＝指揮・s2＝作業・s3＝レビュー・s4＝作業
    expect(cliSeatFixes(manager, seats, billingOf, has)).toEqual([
      { seatId: 's1', providerId: CLI_PROVIDER_ID, modelId: 'claude' },
      { seatId: 's2', providerId: AGENT_PROVIDER_ID, modelId: 'claude' },
      { seatId: 's3', providerId: CLI_PROVIDER_ID, modelId: 'claude' },
    ])
    // Gemini CLI の作業者の形は API キーなので、s4 は読むだけのまま（料金のかかる形に、勝手に替えない）
  })

  it('一覧が届いていない・CLI でない席は、替えない', () => {
    expect(cliSeatFixes(manager, [seat('s1', AGENT_PROVIDER_ID, 'codex'), seat('s2', 'openai', 'gpt')], billingOf, has)).toEqual([])
    expect(modelIdFor('claude:sonnet', has, CLI_PROVIDER_ID)).toBe('claude:sonnet')
    expect(modelIdFor('claude:sonnet', has, AGENT_PROVIDER_ID)).toBe('claude')
  })
})
