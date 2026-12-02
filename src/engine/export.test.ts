import { describe, expect, it } from 'vitest'
import { exportFileName, toMarkdown } from './export'
import { seat, seatEntry, userEntry } from './testUtil'

const a = seat('a', 'アルファ')
const b = seat('b', 'ベータ')

describe('Markdown 書き出し', () => {
  it('話者ごとに見出しを付け、記録の順に並べる', () => {
    const md = toMarkdown('テストの会話', [
      userEntry('質問です'),
      seatEntry(a, 'Aの答え', { modelId: 'x/model-a', round: 1 }),
      seatEntry(b, 'Bの答え', { modelId: 'x/model-b', round: 1 }),
      seatEntry(a, 'まとめです', { modelId: 'x/model-a', kind: 'summary' }),
    ])
    expect(md).toBe(
      [
        '# テストの会話',
        '',
        '## ユーザー',
        '',
        '質問です',
        '',
        '## アルファ（x/model-a） — ラウンド 1',
        '',
        'Aの答え',
        '',
        '## ベータ（x/model-b） — ラウンド 1',
        '',
        'Bの答え',
        '',
        '## アルファ（x/model-a） — まとめ',
        '',
        'まとめです',
        '',
      ].join('\n'),
    )
  })

  it('マネージャー型の成果物には、タスクと回数を付ける', () => {
    const md = toMarkdown('t', [seatEntry(a, '成果物です', { kind: 'task', taskId: 't2', attempt: 2 })])
    expect(md).toContain('## アルファ — 成果物・タスク t2・2回目')
  })

  it('停止・失敗した発言は、その旨を書く。生成中の発言は出さない', () => {
    const md = toMarkdown('t', [
      seatEntry(a, '途中まで', { status: 'aborted' }),
      seatEntry(b, '', { status: 'error', error: 'HTTP 401' }),
      seatEntry(a, '生成中', { status: 'streaming' }),
    ])
    expect(md).toContain('途中まで\n\n（途中で停止）')
    expect(md).toContain('（エラー：HTTP 401）')
    expect(md).not.toContain('生成中')
  })

  it('ファイル名に使えない文字を除く', () => {
    expect(exportFileName('設計: A/B テスト?')).toBe('設計 A B テスト.md')
    expect(exportFileName('  ')).toBe('conversation.md')
  })
})
