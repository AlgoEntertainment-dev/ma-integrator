import { describe, expect, it } from 'vitest'
import { componentPath, describeError, lastError, maskSecrets, recordError, reportText } from './report'

// 0.6.8（B）：報告用の情報。入れてよいものだけを入れ、利用者の名前・キー・メール・会話の中身は伏せる

describe('伏せる', () => {
  it('ファイルの場所の利用者の名前を伏せる（Windows・JSON の中・Mac・Linux・WSL）', () => {
    expect(maskSecrets('at C:\\Users\\taro\\AppData\\x.json')).toBe('at C:\\Users\\<user>\\AppData\\x.json')
    expect(maskSecrets('"C:\\\\Users\\\\taro\\\\a"')).toBe('"C:\\\\Users\\\\<user>\\\\a"')
    expect(maskSecrets('c:/users/Taro Yamada/a')).toBe('c:/users/<user>/a')
    expect(maskSecrets('/Users/hanako/x and /home/jiro/y')).toBe('/Users/<user>/x and /home/<user>/y')
    expect(maskSecrets('/mnt/c/Users/taro/x')).toBe('/mnt/c/Users/<user>/x')
  })

  it('メールアドレスとキーらしいものを伏せる', () => {
    const text = maskSecrets('mail a.b+c@example.co.jp key sk-ant-api03-abcdefghijk AIzaSyA1234567890abcdefgh ghp_abcdefghijkl Bearer abc.def.ghi1 https://x.example/?key=zzz123&a=1 AKIAABCDEFGHIJKLMNOP')
    expect(text).not.toMatch(/example\.co\.jp|sk-ant|AIza|ghp_|abc\.def|zzz123|AKIA/)
    expect(text).toContain('<email>')
    expect(text).toContain('<secret>')
  })

  it('長い引用（会話の中身が入りうる）を伏せる', () => {
    expect(maskSecrets('Unexpected token in "これは会話の中身の文章で、外に出してはいけないものです"')).toBe('Unexpected token in "<text>"')
    expect(maskSecrets("reading 'toLocaleString'")).toBe("reading 'toLocaleString'")
  })
})

describe('エラーの短い説明と場所', () => {
  it('1行にして、長さを切る', () => {
    const d = describeError(new TypeError(`Cannot read\n properties ${'x'.repeat(400)}`))
    expect(d.startsWith('TypeError: Cannot read properties')).toBe(true)
    expect(d.length).toBeLessThanOrEqual(200)
    const react = new Error(
      'Minified React error #31; visit https://react.dev/errors/31?args[]=object%20with%20keys%20%7Bbroken%7D for the full message or use the non-minified dev environment for full errors and additional helpful warnings.',
    )
    expect(describeError(react)).toBe('Error: React error #31 (object with keys {broken})')
    expect(describeError('plain C:\\Users\\taro\\x')).toBe('plain C:\\Users\\<user>\\x')
  })

  it('部品の並びから、近い部品の名前を3つまで取り出す', () => {
    expect(componentPath('\n    at Broken (http://x/a.js:1:2)\n    at div\n    at Transcript (http://x/a.js:3:4)\n    at ErrorBoundary\n    at App')).toBe('Broken < Transcript < ErrorBoundary')
    expect(componentPath(undefined)).toBe('')
    // 配る版で短くなった名前は入れない
    expect(componentPath('\n    at Bb\n    at Lb\n    at Transcript')).toBe('Transcript')
  })

  it('最後のエラーを控える（保存領域が無くても、この画面のあいだは覚えている）', () => {
    recordError(new Error('boom at C:\\Users\\taro\\x'), '会話の本文 / Broken')
    expect(lastError()).toEqual({ message: 'Error: boom at C:\\Users\\<user>\\x', where: '会話の本文 / Broken' })
  })
})

describe('報告の文', () => {
  it('決めた欄だけを入れる', () => {
    const text = reportText({
      appVersion: '0.7.2',
      osVersion: 'Windows 11 (10.0.26200.1) x86_64',
      clis: [
        { kind: 'claude', version: '2.1.0', registered: true },
        { kind: 'codex', version: 'C:\\Users\\taro\\codex 0.9', registered: false },
      ],
      lastError: { message: 'TypeError: x', where: '会話の本文 / Broken' },
    })
    const lines = text.split('\n')
    expect(lines).toHaveLength(7)
    expect(text).toContain('0.7.2')
    expect(text).toContain('Windows 11 (10.0.26200.1) x86_64')
    expect(text).toContain('claude 2.1.0')
    expect(text).toContain('codex C:\\Users\\<user>\\codex 0.9（未登録）')
    expect(text).toContain('TypeError: x')
    expect(text).not.toContain('taro')
  })

  it('分からない欄は「分かりません」・無い欄は「なし」', () => {
    const text = reportText({ appVersion: null, osVersion: null, clis: null, lastError: null })
    expect(text).toContain('アプリの版: 分かりません')
    expect(text).toContain('最後のエラー: なし')
    expect(text).toContain('CLI: 分かりません')
  })
})
