import { describe, expect, it } from 'vitest'
import { needRows } from '../app/managerView'
import type { PlanTask } from './plan'
import { planInstruction, WEB_3D_RULE } from './prompts'
import { meetsNeed, needGaps, seatCard, TRIPO_WEB_SITE, web3dTask } from './team'
import type { Seat } from './types'

// 0.6.10（B）：3D の API のキー（Tripo など）が無いときは、内蔵ブラウザで Tripo のサイトを使う道を、計画の手本にする

const gemini: Seat = { id: 'g', name: 'Gemini', providerId: 'google', modelId: 'gemini-3-pro' }
const claude: Seat = { id: 'a', name: '実装係', providerId: 'agent', modelId: 'claude' }
const webCard = seatCard(gemini, { browser: true })
const plainCard = seatCard(claude, { access: { network: false, mcp: [] } })
const task = (extra: Partial<PlanTask> = {}): PlanTask => ({ id: 't2', seatId: 'g', instruction: '3D にする', doneCriteria: 'glb がある', dependsOn: [], needs: ['3d', 'browser:web'], sites: [TRIPO_WEB_SITE], ...extra })

describe('0.6.10（B）：Tripo のサイトで 3D', () => {
  it('needs に 3d と browser:web、sites に tripo3d.ai がある作業だけが、ブラウザの道', () => {
    expect(web3dTask(task())).toBe(true)
    expect(web3dTask(task({ sites: ['https://studio.tripo3d.ai/workspace'] }))).toBe(true)
    expect(web3dTask(task({ sites: ['example.com'] }))).toBe(false)
    expect(web3dTask(task({ sites: ['tripo3d.ai.example.com'] }))).toBe(false)
    expect(web3dTask(task({ needs: ['3d'] }))).toBe(false)
    expect(web3dTask(task({ revoked: ['browser:web'] }))).toBe(false)
  })

  it('3d は、browser:web の席が Tripo のサイトでやることで満たせる（名刺の突き合わせ・承認の画面）', () => {
    expect(webCard.abilities).toContain('browser:web')
    expect(webCard.abilities).not.toContain('3d')
    expect(meetsNeed(webCard, '3d', task())).toBe(true)
    expect(meetsNeed(webCard, '3d', task({ sites: [] }))).toBe(false)
    expect(meetsNeed(plainCard, '3d', task({ seatId: 'a' }))).toBe(false)
    expect(needGaps([task()], [webCard, plainCard])).toEqual([])
    expect(needGaps([task({ sites: [] })], [webCard, plainCard])[0].missing).toEqual(['3d'])
    expect(needRows(task(), [webCard]).find((r) => r.need === '3d')?.ok).toBe(true)
  })

  it('3D の API を使える作業者がいなくて、browser:web の作業者がいれば、計画の手本に Tripo のサイトの流れを書く', () => {
    expect(WEB_3D_RULE).toContain(TRIPO_WEB_SITE)
    expect(WEB_3D_RULE).toContain('glb')
    expect(planInstruction([webCard, plainCard])).toContain(WEB_3D_RULE)
    expect(planInstruction([plainCard])).not.toContain(WEB_3D_RULE)
    const with3d = { ...webCard, abilities: [...webCard.abilities, '3d'] }
    expect(planInstruction([with3d, plainCard])).not.toContain(WEB_3D_RULE)
  })
})
