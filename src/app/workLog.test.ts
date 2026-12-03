import { describe, expect, it } from 'vitest'
import { readableLog } from './workLog'

// 0.6.63：マネージャーの作業記録の JSON を、読める形にする
describe('readableLog', () => {
  it('計画は、作業ごとに、指示・完成の条件・順番を出す（空の欄は出さない）', () => {
    const plan = {
      open: { action: '', file: '', reply: '', target: '' },
      overallCriteria: ['node --test が通る'],
      tasks: [
        { id: 't1', seat: 'Codex', instruction: 'countLeft を足す', doneCriteria: ['テストが通る'], dependsOn: [], attachments: [], needs: [], images: 0, music: 0, models3d: 0, videos: 0, imageFiles: [], imageTool: '', imageModel: '', checkpoint: false, previous: [], playChecks: [], sites: [] },
        { id: 't2', seat: 'Codex', instruction: 'clearDone を足す', doneCriteria: ['ボタンがある'], dependsOn: ['t1'], attachments: [], needs: [], images: 2, music: 0, models3d: 0, videos: 0, imageFiles: [], imageTool: '', imageModel: '', checkpoint: true, previous: [], playChecks: ['押すと消える'], sites: [] },
      ],
    }
    const out = readableLog(JSON.stringify(plan))!
    expect(out).toContain('計画（作業 2 個）')
    expect(out).toContain('**t1（Codex）**')
    expect(out).toContain('countLeft を足す')
    expect(out).toContain('  - テストが通る')
    expect(out).toContain('先に終わらせる作業：t1')
    expect(out).toContain('作るもの：画像 2')
    expect(out).toContain('途中で、人が確かめる')
    expect(out).toContain('  - 押すと消える')
    expect(out).toContain('全体の完成の条件')
    expect(out).not.toContain('{')
    expect(out).not.toContain('開く・止める')
    expect(out).not.toContain('音楽')
  })

  it('開くだけの頼みは、開くことと返事を出す', () => {
    const out = readableLog(JSON.stringify({ tasks: [], overallCriteria: [], open: { action: 'open', target: '', file: 'index.html', reply: '開きます。' } }))!
    expect(out).toContain('開く・止める：open（index.html）')
    expect(out).toContain('開きます。')
    expect(out).not.toContain('計画（作業')
  })

  it('確かめの判定は、まとめ・✓✗・気になる所を出す', () => {
    const out = readableLog('```json\n' + JSON.stringify({ criteria: [{ index: 1, met: true, evidence: 'テストが通った' }, { index: 2, met: false, evidence: '5つ目が無い' }], issues: [{ severity: 'major', note: '1つ足りない' }], summary: '不合格' }) + '\n```')!
    expect(out).toContain('**まとめ**：不合格')
    expect(out).toContain('- ✓ 条件 1：テストが通った')
    expect(out).toContain('- ✗ 条件 2：5つ目が無い')
    expect(out).toContain('- 重い：1つ足りない')
  })

  it('別の会社のレビューは、ファイルごとの指摘を出す', () => {
    const out = readableLog(JSON.stringify({ findings: [{ file: 'todo.js', note: '空の配列で落ちる' }], summary: 'おおむね良い' }))!
    expect(out).toContain('**まとめ**：おおむね良い')
    expect(out).toContain('- `todo.js`：空の配列で落ちる')
  })

  it('直しの作業と、作業ノートも読める形にする', () => {
    expect(readableLog(JSON.stringify({ seat: 'Codex', instruction: '直す', doneCriteria: ['通る'] }))).toContain('直す作業（Codex）')
    const note = readableLog(JSON.stringify({ decisions: '- 色は青', progress: '- t1 済み', artifacts: '', replaced: [] }))!
    expect(note).toContain('**決めたこと**\n- 色は青')
    expect(note).not.toContain('成果物')
  })

  it('JSON でない・形の分からないものは、undefined（元のまま出す）', () => {
    expect(readableLog('ふつうの文です')).toBeUndefined()
    expect(readableLog('{ こわれた')).toBeUndefined()
    expect(readableLog(JSON.stringify({ something: 1 }))).toBeUndefined()
    expect(readableLog('[1, 2]')).toBeUndefined()
  })
})
