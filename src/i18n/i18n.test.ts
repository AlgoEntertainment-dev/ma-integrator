import { describe, expect, it } from 'vitest'
import { en } from './en'
import { detectLanguage, language, messagesFor, t } from './index'
import { ja } from './ja'

// 画面の言葉：日本語と英語が、同じ形であること。言葉の選び方。

type Shape = Record<string, unknown>

/** 項目の場所と、種類（文字・関数の引数の数・配列の長さ）を、全部並べる */
function shapeOf(value: unknown, path = ''): string[] {
  if (typeof value === 'function') return [`${path}: fn(${value.length})`]
  if (Array.isArray(value)) return [`${path}: array(${value.length})`, ...value.flatMap((v, i) => shapeOf(v, `${path}[${i}]`))]
  if (value && typeof value === 'object') return Object.entries(value as Shape).flatMap(([key, v]) => shapeOf(v, path ? `${path}.${key}` : key))
  return [`${path}: ${typeof value}`]
}

describe('日本語と英語の文言', () => {
  it('同じ項目が、同じ順に、同じ種類（文字か、関数か。関数なら、引数の数）で入っている', () => {
    expect(shapeOf(en)).toEqual(shapeOf(ja))
    expect(shapeOf(ja).length).toBeGreaterThan(1000)
  })

  it('英語の文言に、日本語の文字が残っていない（アプリの名前と、「画面の言葉」の項目を除く）', () => {
    const leftovers: string[] = []
    const walk = (value: unknown, path: string): void => {
      if (typeof value === 'string') {
        if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(value) && path !== 'settings.language' && path !== 'appName') leftovers.push(`${path}: ${value.slice(0, 40)}`)
      } else if (typeof value === 'function') {
        // 引数に、見本の値を入れて、返ってきた文を見る
        let out: unknown
        try {
          out = (value as (...args: unknown[]) => unknown)(...Array.from({ length: value.length }, (_, i) => (i === 0 ? 2 : 'x')))
        } catch {
          out = ''
        }
        walk(out, path)
      } else if (value && typeof value === 'object') {
        for (const [key, v] of Object.entries(value as Shape)) walk(v, path ? `${path}.${key}` : key)
      }
    }
    walk(en, '')
    expect(leftovers).toEqual([])
  })

  it('空の文言が無い（日本語で空でないものは、英語でも空でない）', () => {
    const empty: string[] = []
    const walk = (a: unknown, b: unknown, path: string): void => {
      if (typeof a === 'string' && typeof b === 'string') {
        if (a.trim() !== '' && b.trim() === '') empty.push(path)
      } else if (a && b && typeof a === 'object' && typeof b === 'object') {
        for (const key of Object.keys(a as Shape)) walk((a as Shape)[key], (b as Shape)[key], path ? `${path}.${key}` : key)
      }
    }
    walk(ja, en, '')
    expect(empty).toEqual([])
  })
})

describe('言葉の選び方', () => {
  const storage = (value: string | null): Pick<Storage, 'getItem'> => ({ getItem: () => value })

  it('控えてあるものが先。無ければ、OS の言葉（日本語なら日本語、ほかは英語）', () => {
    expect(detectLanguage(storage('en'), 'ja-JP')).toBe('en')
    expect(detectLanguage(storage('ja'), 'en-US')).toBe('ja')
    expect(detectLanguage(storage(null), 'ja-JP')).toBe('ja')
    expect(detectLanguage(storage(null), 'en-US')).toBe('en')
    expect(detectLanguage(storage(null), 'fr-FR')).toBe('en')
    expect(detectLanguage(storage('zz'), 'ja')).toBe('ja')
    expect(detectLanguage(storage(null), undefined)).toBe('ja')
    // 保存領域が読めなくても、止まらない
    expect(detectLanguage({ getItem: () => { throw new Error('denied') } }, 'en-US')).toBe('en')
  })

  it('保存領域が無い環境（テスト、サーバー版のエンジン）では、日本語', async () => {
    expect(detectLanguage(undefined, 'en-US')).toBe('ja')
    expect(language).toBe('ja')
    expect(t).toBe(ja)
    expect(await messagesFor('en')).toBe(en)
    expect((await messagesFor('ja')).settings.title).toBe('設定')
    expect((await messagesFor('en')).settings.title).toBe('Settings')
  })
})
