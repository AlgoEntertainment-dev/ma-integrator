import { describe, expect, it } from 'vitest'
import { accessNeeded, cardText, normalizeNeed, normalizeSite, seatCard, taskAccess } from './team'
import { parsePlan } from './plan'
import { agentAccessNote } from './prompts'
import { accessRows } from '../app/managerView'
import type { PlanTask } from './plan'

// 0.6.0（B）：内蔵ブラウザを、計画の needs で、作業ごとに許す

const seat = { id: 's1', name: '作業者', providerId: 'agent', modelId: 'claude' }

describe('0.6.2：作業ごとに開くサイト', () => {
  it('サイトの名前を、決まった形に直す', () => {
    expect(normalizeSite('https://WWW.Shop.Example:443/a?q=1')).toBe('shop.example')
    expect(normalizeSite('*.docs.example')).toBe('docs.example')
    expect(normalizeSite('localhost')).toBeUndefined()
    expect(normalizeSite('bad host.example')).toBeUndefined()
  })

  it('外のサイトも使う作業だけ、計画の sites を読み、作業に渡す', () => {
    const worker = { ...seat, id: 'w1', name: '作業者' }
    const read = (task: Record<string, unknown>) => {
      const out = parsePlan(JSON.stringify({ tasks: [{ id: 't1', seat: '作業者', instruction: 'x', doneCriteria: ['一覧に5社ある', '出典の URL がある', '表が1つある'], dependsOn: [], ...task }] }), [worker])
      if (!out.ok) throw new Error(JSON.stringify(out.error))
      return out.plan.tasks[0]
    }
    expect(read({ needs: ['browser:web'], sites: ['https://Shop.example/x', 'shop.example', 'bad host', 'docs.example'] })?.sites).toEqual(['shop.example', 'docs.example'])
    expect(read({ needs: ['browser'], sites: ['shop.example'] })?.sites).toBeUndefined()
    const card = seatCard(seat, { access: { network: true, mcp: [], browser: true } })
    expect(taskAccess({ needs: ['browser:web'], sites: ['shop.example'] }, card).sites).toEqual(['shop.example'])
    // 書いていなければ空（開くたびに聞く）。この PC の中だけなら、渡さない
    expect(taskAccess({ needs: ['browser:web'] }, card).sites).toEqual([])
    expect(taskAccess({ needs: ['browser'], sites: ['shop.example'] }, card).sites).toBeUndefined()
    expect(agentAccessNote({ network: false, mcp: [], browser: 'external', sites: ['shop.example'] })).toContain('shop.example')
  })
})

describe('built-in browser needs', () => {
  it('is an ability only when the browser is turned on for an agent that gets the relay', () => {
    expect(seatCard(seat, { access: { network: true, mcp: [] } }).abilities).not.toContain('browser')
    const card = seatCard(seat, { access: { network: true, mcp: [], browser: true } })
    expect(card.abilities).toEqual(expect.arrayContaining(['browser', 'browser:web']))
    expect(cardText(card)).toContain('内蔵ブラウザ')
  })

  it('reads the words a manager may write', () => {
    expect(normalizeNeed('Browser')).toBe('browser')
    expect(normalizeNeed('内蔵ブラウザ')).toBe('browser')
    expect(normalizeNeed('browser:external')).toBe('browser:web')
  })

  it('gives this PC only, or outside sites too, and the person can take it away', () => {
    const card = seatCard(seat, { access: { network: true, mcp: [], browser: true } })
    expect(taskAccess({ needs: ['browser'] }, card).browser).toBe('local')
    expect(taskAccess({ needs: ['browser', 'browser:web'] }, card).browser).toBe('external')
    expect(taskAccess({ needs: ['browser:web'], revoked: ['browser:web'] }, card).browser).toBeUndefined()
    // 名刺に無ければ、許さない
    expect(taskAccess({ needs: ['browser'] }, seatCard(seat, { access: { network: true, mcp: [] } })).browser).toBeUndefined()
  })

  it('tells the worker what it may do, and reads a request for more', () => {
    const note = agentAccessNote({ network: false, mcp: [], browser: 'local' })
    expect(note).toContain('app_browser__open')
    expect(note).toContain('この PC の中のページ')
    expect(accessNeeded('ACCESS_NEEDED: browser:web — 外の資料を見たい', { network: false, mcp: [], browser: 'local' })).toEqual({ needs: ['browser:web'], reason: '外の資料を見たい' })
    expect(accessNeeded('ACCESS_NEEDED: browser — 画面を確かめたい', { network: false, mcp: [], browser: 'local' })).toBeUndefined()
  })

  it('shows a row on the plan approval, and outside sites stand out', () => {
    const card = seatCard(seat, { access: { network: true, mcp: [], browser: true } })
    const task = { id: 't1', seatId: 's1', instruction: 'x', doneCriteria: 'y', dependsOn: [], needs: ['browser:web'] } as PlanTask
    expect(accessRows(task, [card], [])).toEqual([{ need: 'browser:web', kind: 'browser', granted: true, outside: true }])
  })
})
