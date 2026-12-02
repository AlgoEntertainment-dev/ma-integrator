import { describe, expect, it } from 'vitest'
import {
  GLOBAL_SCOPE,
  MAX_ITEM_CHARS,
  MAX_USED_CHARS,
  MAX_USED_ITEMS,
  addMemory,
  formatMemory,
  looksSecret,
  memoryNote,
  parseMemory,
  relevance,
  selectMemories,
  today,
  workspaceScope,
  type MemoryItem,
} from './memory'

// 記憶の、計算の部分（メモの読み書きの形、鍵らしいものを覚えない、会話に添えるものの選び方）。

describe('メモ（Markdown）の形', () => {
  it('1行が、1つの記憶。書いて、読むと、元に戻る', () => {
    const items: MemoryItem[] = [
      { id: 'a1', text: '返事は、です・ます調で', date: '2026-11-18' },
      { id: 'b2', text: 'コードの例は TypeScript で', date: '' },
    ]
    const markdown = formatMemory('全体の記憶', items)
    expect(markdown).toContain('# 全体の記憶')
    expect(markdown).toContain('- [2026-11-18] 返事は、です・ます調で <!-- id:a1 -->')
    expect(markdown).toContain('- コードの例は TypeScript で <!-- id:b2 -->')
    expect(parseMemory(markdown)).toEqual({ label: '全体の記憶', items })
  })

  it('人が手で足した行（番号も日付も無い）も、読める。見出しや説明の行は、記憶にしない', () => {
    const parsed = parseMemory(['# C:/work/app', '', 'これは説明です', '- テストは vitest で書く', '  - 字下げした行も、1つの記憶', '-ハイフンだけの行は違う', '- ', '- [2026-01-02] 日付つき'].join('\r\n'))
    expect(parsed.label).toBe('C:/work/app')
    expect(parsed.items.map((i) => i.text)).toEqual(['テストは vitest で書く', '字下げした行も、1つの記憶', '日付つき'])
    expect(parsed.items[2].date).toBe('2026-01-02')
    // 番号は、読むたびに同じ
    expect(parseMemory('- テストは vitest で書く').items[0].id).toBe(parsed.items[0].id)
    // 同じ番号が2つあっても、別のものとして扱う
    const dup = parseMemory('- あ <!-- id:x1 -->\n- い <!-- id:x1 -->').items
    expect(new Set(dup.map((i) => i.id)).size).toBe(2)
  })

  it('長すぎる文は、切る。改行は、空白にする', () => {
    const added = addMemory([], `1行目\n2行目 ${'あ'.repeat(1000)}`, '2026-11-18')
    expect(added.ok && added.item.text.startsWith('1行目 2行目')).toBe(true)
    expect(added.ok && added.item.text.length).toBe(MAX_ITEM_CHARS)
  })

  it('作業場所の記憶の名前は、場所から決まる（書き方の違いでは、変わらない）', () => {
    expect(workspaceScope('C:\\Work\\App\\')).toBe(workspaceScope('c:/work/app'))
    expect(workspaceScope('C:/work/app')).not.toBe(workspaceScope('C:/work/app2'))
    expect(workspaceScope('C:/work/app')).toMatch(/^ws-[0-9a-f]{8}$/)
    expect(GLOBAL_SCOPE).toBe('global')
  })
})

describe('API キーやパスワードらしいものは、覚えない', () => {
  it('よくある鍵の形・「パスワードは…」の書き方・長い英数字の並び', () => {
    for (const text of [
      'キーは sk-abcdefghijklmnopqrstuvwx です',
      'AWS は AKIAABCDEFGHIJKLMNOP',
      'ghp_abcdefghijklmnopqrstuvwxyz0123',
      'AIzaSyA-abcdefghijklmnopqrstuvwxyz012',
      'パスワードは hunter2222 です',
      'password: correct-horse',
      'API key = abcd1234',
      'トークン：abcdef123456',
      'これ→ 0123456789abcdef0123456789abcdef01234567',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
    ]) {
      expect(looksSecret(text), text).toBe(true)
      expect(addMemory([], text, '2026-11-18')).toEqual({ ok: false, reason: 'secret' })
    }
  })

  it('ふつうの文は、覚えられる（「パスワード」という言葉が出てくるだけなら、よい）', () => {
    for (const text of ['返事は短く', 'パスワードの話は、やさしく説明してほしい', 'API キーは、環境変数から読む決まり', 'リポジトリは github.com/example/app', 'トークン数より、分かりやすさを大事にする']) {
      expect(looksSecret(text), text).toBe(false)
    }
  })
})

describe('記憶を足す', () => {
  it('空・同じ文は、足さない', () => {
    const first = addMemory([], '  返事は短く  ', '2026-11-18')
    expect(first.ok && first.item).toMatchObject({ text: '返事は短く', date: '2026-11-18' })
    const items = first.ok ? first.items : []
    expect(addMemory(items, '返事は短く', '2026-11-19')).toEqual({ ok: false, reason: 'duplicate' })
    expect(addMemory(items, '   ', '2026-11-19')).toEqual({ ok: false, reason: 'empty' })
    const second = addMemory(items, 'コードは Rust', '2026-11-19')
    expect(second.ok && second.items).toHaveLength(2)
    expect(second.ok && second.item.id).not.toBe(items[0].id)
  })
})

describe('会話に添える記憶の選び方', () => {
  const item = (text: string, date = '2026-01-01'): MemoryItem => ({ id: text.slice(0, 12), text, date })

  it('少ないあいだは、全部（全体と、その作業場所）', () => {
    const used = selectMemories(
      [
        { key: GLOBAL_SCOPE, items: [item('返事は短く'), item('敬語で')] },
        { key: 'ws-1', items: [item('テストは vitest')] },
      ],
      'なんでもない質問',
    )
    expect(used.map((m) => [m.scope, m.text])).toEqual([
      [GLOBAL_SCOPE, '返事は短く'],
      [GLOBAL_SCOPE, '敬語で'],
      ['ws-1', 'テストは vitest'],
    ])
  })

  it('多いときは、依頼の文と言葉が重なるものを先に、上限まで。AI は呼ばない', () => {
    const many = Array.from({ length: 40 }, (_, i) => item(`どうでもよい覚え書きの${i}番`))
    const target = item('確定申告の書類は、毎年2月に税理士へ送る')
    const used = selectMemories([{ key: GLOBAL_SCOPE, items: [...many.slice(0, 20), target, ...many.slice(20)] }], '確定申告の書類について教えて')
    expect(used).toHaveLength(MAX_USED_ITEMS)
    expect(used[0].text).toBe(target.text)
    expect(relevance(target.text, '確定申告の書類について教えて')).toBeGreaterThan(relevance(many[0].text, '確定申告の書類について教えて'))
  })

  it('合計の文字数も、上限の中に収める。重なりが同じなら、新しいものを先に', () => {
    const long = Array.from({ length: 10 }, (_, i) => item(`${i}:${'あ'.repeat(300)}`, `2026-01-${String(i + 1).padStart(2, '0')}`))
    const used = selectMemories([{ key: GLOBAL_SCOPE, items: long }], '関係ない依頼')
    expect(used.reduce((n, m) => n + m.text.length, 0)).toBeLessThanOrEqual(MAX_USED_CHARS)
    expect(used.length).toBeGreaterThan(0)
    expect(used[0].text.startsWith('9:')).toBe(true)
  })

  it('AI への指示に添える文：無ければ、足さない', () => {
    expect(memoryNote([])).toBeUndefined()
    const note = memoryNote([{ id: 'a', text: '返事は短く', scope: GLOBAL_SCOPE }])!
    expect(note).toContain('# 覚えていること')
    expect(note).toContain('- 返事は短く')
  })

  it('今日の日付', () => {
    expect(today(new Date(2026, 10, 8))).toBe('2026-11-08')
  })
})
