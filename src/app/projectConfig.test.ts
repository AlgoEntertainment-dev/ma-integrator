import { describe, expect, it } from 'vitest'
import { seatCard, taskAccess, type PlanTask, type Seat } from '../engine'
import { agentBrief, agentInstructionFilesNote } from '../engine/prompts'
import { accessRows, toggleRevoked } from './managerView'
import { changedAgentConfig, isAgentConfigPath } from './selectors'

// 0.6.0（B2）：作業場所の設定と、自分の MCP
const claude: Seat = { id: 'w', name: '作業係', providerId: 'agent', modelId: 'claude' }

describe('作業場所の設定と、自分の MCP', () => {
  it('自分の MCP は名刺に載り、承認の画面で作業ごとに外せる', () => {
    const card = seatCard(claude, { access: { network: true, mcp: [], own: ['github', 'db'] } })
    expect(card.ownMcp).toEqual(['github', 'db'])
    const task: PlanTask = { id: 't1', seatId: 'w', instruction: 'x', doneCriteria: 'y', dependsOn: [] }
    const rows = accessRows(task, [card], [])
    expect(rows.map((r) => [r.kind, r.need, r.granted])).toEqual([
      ['own', 'own:github', true],
      ['own', 'own:db', true],
    ])
    expect(taskAccess(task, card).ownMcpOff).toBeUndefined()
    const off = { ...task, revoked: toggleRevoked(task, 'own:db', false) }
    expect(taskAccess(off, card)).toEqual({ network: false, mcp: [], ownMcpOff: ['db'] })
    expect(accessRows(off, [card], []).find((r) => r.need === 'own:db')?.granted).toBe(false)
    // 「いつも断る」の作業場所では、名刺に access が無い（自分の MCP も出ない）
    expect(seatCard(claude, {}).ownMcp).toBeUndefined()
  })

  it('設定のファイルの書き換えを見つける（Rust と同じ決まり）', () => {
    for (const p of ['.claude/settings.json', 'sub/CLAUDE.md', 'AGENTS.md', '.mcp.json', '.codex/config.toml', 'a\\.cursor\\rules.mdc', '.agents/skills/a/SKILL.md']) expect(isAgentConfigPath(p), p).toBe(true)
    for (const p of ['src/main.ts', 'README.md', 'MAIC_NOTES.md', '.maic-shots/a.png', 'settings.json']) expect(isAgentConfigPath(p), p).toBe(false)
    const states = [{ agent: { kind: 'claude' as const, key: 'a', files: ['src/a.ts', '.claude/settings.json'], additions: 1, deletions: 0 } }, { agent: { kind: 'codex' as const, key: 'b', files: ['.claude/settings.json', 'AGENTS.md'], additions: 1, deletions: 0 } }, {}]
    expect(changedAgentConfig(states)).toEqual(['.claude/settings.json', 'AGENTS.md'])
  })

  it('指示のファイルを自分で読まない CLI には、読むように頼む', () => {
    expect(agentInstructionFilesNote('claude')).toContain('AGENTS.md・GEMINI.md')
    expect(agentInstructionFilesNote('claude')).not.toContain('CLAUDE.md')
    expect(agentInstructionFilesNote('codex')).toContain('CLAUDE.md・GEMINI.md')
    expect(agentInstructionFilesNote('grok')).toContain('AGENTS.md・CLAUDE.md・GEMINI.md')
    const task = { id: 't1', instruction: '直す', doneCriteria: '動く' }
    expect(agentBrief(task, [], undefined, 'grok', undefined, undefined, { projectConfig: true })).toContain('# 作業場所の決まり')
    expect(agentBrief(task, [], undefined, 'grok')).not.toContain('# 作業場所の決まり')
  })
})
