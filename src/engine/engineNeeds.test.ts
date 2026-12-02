import { describe, expect, it } from 'vitest'
import { accessNeeded, cardText, normalizeNeed, seatCard, serverEngine, taskAccess } from './team'
import { parsePlan } from './plan'
import { agentAccessNote, AGENT_RULES, LARGE_FILES_RULE } from './prompts'
import { accessRows, toggleRevoked } from '../app/managerView'
import { BLENDER_MCP_COMMIT, MCP_PRESETS } from '../app/mcp'
import { ja } from '../i18n/ja'

// 0.6.4（C）：エンジン（Blender・Godot）を、作業者が MCP で操作する。エディターの中でコードが動くので、人が作業ごとに許す

const seat = { id: 's1', name: '作業者', providerId: 'agent', modelId: 'claude' }
const engines = { blender: ['Blender'], godot: ['Godot'] }

describe('0.6.4：エンジンの needs', () => {
  it('エンジンの見本のサーバーを、つなぎ先で見分ける（Rust と同じ決まり）', () => {
    const target = (id: string) => {
      const tr = MCP_PRESETS.find((p) => p.id === id)!.server.transport
      return tr.kind === 'stdio' ? [tr.command, ...tr.args].join(' ') : tr.url
    }
    expect(serverEngine(target('blender'))).toBe('blender')
    expect(serverEngine(target('godot'))).toBe('godot')
    expect(serverEngine(target('playwright'))).toBeUndefined()
    expect(target('blender')).toContain(BLENDER_MCP_COMMIT)
    expect(target('godot')).toContain('@coding-solo/godot-mcp@0.1.1')
  })

  it('マネージャーが書く言い方を、決まった形に直す', () => {
    expect(normalizeNeed('Blender')).toBe('engine:blender')
    expect(normalizeNeed('engine:Godot')).toBe('engine:godot')
    expect(normalizeNeed('engine:unity')).toBe('engine:unity')
  })

  it('エンジンの MCP があるときだけ、名刺に載る。ふつうの MCP としては見せない', () => {
    expect(seatCard(seat, { access: { network: true, mcp: [] } }).abilities.some((a) => a.startsWith('engine:'))).toBe(false)
    const card = seatCard(seat, { access: { network: true, mcp: ['DB'], engines } })
    expect(card.abilities).toEqual(expect.arrayContaining(['engine:blender', 'engine:godot', 'mcp:DB']))
    expect(card.abilities).not.toContain('mcp:Blender')
    expect(cardText(card)).toContain('エディターの中ではコードが動く')
  })

  it('計画を読んだときは外しておき、人がチェックを入れた作業だけ、エディターとその MCP を渡す', () => {
    const worker = { ...seat, id: 'w1', name: '作業者' }
    const out = parsePlan(
      JSON.stringify({ tasks: [{ id: 't1', seat: '作業者', instruction: 'x', doneCriteria: ['a', 'b', 'c'], dependsOn: [], needs: ['files', 'godot', 'network'] }] }),
      [worker],
    )
    if (!out.ok) throw new Error(JSON.stringify(out.error))
    const task = out.plan.tasks[0]
    expect(task.needs).toEqual(['files', 'engine:godot', 'network'])
    expect(task.revoked).toEqual(['engine:godot'])
    const card = seatCard(worker, { access: { network: true, mcp: [], engines } })
    // 外したまま：エンジンも、その MCP も渡さない
    expect(taskAccess(task, card)).toEqual({ network: true, mcp: [] })
    const rows = accessRows(task, [card], [])
    expect(rows.find((r) => r.need === 'engine:godot')).toEqual({ need: 'engine:godot', kind: 'engine', granted: false })
    // 人がチェックを入れた
    const allowed = { ...task, revoked: toggleRevoked(task, 'engine:godot', true) }
    expect(taskAccess(allowed, card)).toEqual({ network: true, mcp: ['Godot'], engines: ['godot'] })
    // 画面の注意の文（いつも許す設定は無い）
    expect(ja.plan.access.engineWarn).toContain('この作業は、エディターの中でコードが動き、作業用のコピーの外にも触れられます')
  })

  it('作業者への注意と、途中で要ると言われたとき', () => {
    const note = agentAccessNote({ network: false, mcp: ['Blender'], engines: ['blender'] })
    expect(note).toContain('Blender：アプリが、作業用のコピーの中の .blend')
    expect(note).toContain('shots/')
    expect(agentAccessNote({ network: false, mcp: ['Godot'], engines: ['godot'] })).toContain('build/web/')
    expect(accessNeeded('ACCESS_NEEDED: engine:blender — 形を作りたい', { network: false, mcp: [] })).toEqual({ needs: ['engine:blender'], reason: '形を作りたい' })
    expect(accessNeeded('ACCESS_NEEDED: engine:godot — x', { network: false, mcp: ['Godot'], engines: ['godot'] })).toBeUndefined()
  })

  it('0.6.4（A）：大きいファイルの置き場所を、作業者の決まりに書く', () => {
    expect(LARGE_FILES_RULE).toContain('assets/')
    expect(AGENT_RULES).toContain(LARGE_FILES_RULE)
    // 0.6.14：書き出しで選べるなら、上限より小さくする（いちばん重い設定を選ばない）
    expect(LARGE_FILES_RULE).toContain('上限より小さくなる設定を選んで')
  })
})
