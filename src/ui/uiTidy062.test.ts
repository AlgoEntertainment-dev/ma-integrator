import { describe, expect, it } from 'vitest'
import { groupNews } from '../app/selectors'
import type { NewModel } from '../app/types'
import { en } from '../i18n/en'
import { pickHidden } from './rowOverflow'

// 0.6.2（A・B・D）：新着の札・1行に収める席の帯・英語の画面の句読点

describe('新着の札：同じモデルを1行にまとめる', () => {
  const m = (providerId: string, modelId: string, name: string, seenAt = 1): NewModel => ({ providerId, modelId, name, seenAt })

  it('接続先違い（直接・OpenRouter 経由・まとめ払い）を、1行にまとめて、接続先を並べる', () => {
    const groups = groupNews([
      m('openrouter', 'anthropic/claude-x', 'Anthropic: Claude X', 2),
      m('anthropic', 'claude-x', 'Claude X', 3),
      m('anthropic', 'claude-x:batch', 'Claude X (batch)', 3),
      m('openai', 'gpt-y', 'GPT Y', 1),
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0].name).toBe('Claude X')
    expect(groups[0].via).toEqual([
      { providerId: 'anthropic', batch: false },
      { providerId: 'openrouter', batch: false },
      { providerId: 'anthropic', batch: true },
    ])
    expect(groups[1].name).toBe('GPT Y')
  })

  it('同じ接続先を、2度は並べない', () => {
    const groups = groupNews([m('anthropic', 'claude-x', 'Claude X'), m('anthropic', 'claude-x', 'Claude X')])
    expect(groups[0].via).toHaveLength(1)
  })
})

describe('席の帯：狭い窓でも1行に収める', () => {
  const widths = new Map([
    ['seat:a', 100],
    ['seat:b', 100],
    ['seat:c', 100],
    ['add', 30],
    ['memory', 60],
    ['more', 60],
  ])
  const items = ['seat:a', 'seat:b', 'seat:c', 'add', 'memory', 'more']
  const drop = ['seat:c', 'seat:b', 'seat:a', 'add', 'memory', 'more']

  it('入りきるなら、何も隠さない', () => {
    expect(pickHidden(widths, items, drop, 1000, 6, 36).size).toBe(0)
  })

  it('入りきらない分を、決めた順に隠す（「…」の幅も数える）', () => {
    // 全部で 450 + 6*6 = 486。「…」(36+6) を足して 330 に収める（c を隠すと 422、b も隠すと 316）
    const hidden = pickHidden(widths, items, drop, 330, 6, 36)
    expect([...hidden]).toEqual(['seat:c', 'seat:b'])
  })

  it('開いている席は、隠す順に入れない', () => {
    const hidden = pickHidden(widths, items, ['seat:b', 'seat:a', 'add', 'memory', 'more'], 300, 6, 36)
    expect(hidden.has('seat:c')).toBe(false)
  })
})

describe('英語の画面に、日本語の句読点を残さない（ISSUES 256）', () => {
  it('画面の部品で使う記号は、英語の形', () => {
    expect([en.common.comma, en.common.colon, en.common.slash, en.common.paren('x'), en.common.quote('x')]).toEqual([', ', ': ', ' / ', ' (x)', '“x”'])
  })

  it('英語の文に、日本語の句読点が無い', () => {
    const bad: string[] = []
    const walk = (v: unknown, path: string): void => {
      if (typeof v === 'string') {
        if (/[、。：「」（）]/.test(v)) bad.push(`${path}: ${v}`)
      } else if (typeof v === 'function') {
        try {
          const out = (v as (...a: unknown[]) => unknown)('x', 'y', 'z')
          if (typeof out === 'string' && /[、。：「」]/.test(out)) bad.push(`${path}(): ${out}`)
        } catch {
          // 引数の形が違う関数は、とばす
        }
      } else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`)
      }
    }
    walk(en, 'en')
    expect(bad).toEqual([])
  })

  it('秒の単位も、言語ごと', () => {
    expect(en.common.seconds('1.5')).toBe('1.5s')
  })

  it('画面の部品のコードに、日本語の文字を直書きしない（コメントと正規表現は除く）', () => {
    const files = Object.entries(import.meta.glob(['./**/*.ts', './**/*.tsx', '!./**/*.test.ts', '!./**/*.test.tsx'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>)
    expect(files.length).toBeGreaterThan(20)
    const bad: string[] = []
    for (const [file, text] of files) {
      text.split('\n').forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '').trim()
        if (code.startsWith('*') || code.startsWith('/*') || code.startsWith('{/*') || /\/\[|\.split\(\/|\.replace\(\//.test(code)) return
        if (/(['"`]|>)[^'"`<]*[　-ヿ一-鿿！-～]/.test(code)) bad.push(`${file}:${i + 1}: ${code.slice(0, 100)}`)
      })
    }
    expect(bad).toEqual([])
  })
})
