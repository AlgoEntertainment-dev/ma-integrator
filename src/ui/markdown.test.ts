import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DiffView } from './DiffView'
import { diffStat, parseDiff } from './diff'
import { loadHighlight, Markdown } from './Markdown'

const render = (text: string): string => renderToStaticMarkup(createElement(Markdown, { text }))

describe('返事の Markdown 表示', () => {
  it('見出し・箇条書き・表・強調を、要素として表示する', () => {
    const html = render(['# 結論', '', '- 一つ目', '- **二つ目**', '', '| 案 | 費用 |', '|---|---:|', '| A | 100 |'].join('\n'))
    expect(html).toContain('<h1>結論</h1>')
    expect(html).toContain('<li>一つ目</li>')
    expect(html).toContain('<strong>二つ目</strong>')
    expect(html).toContain('<table>')
    expect(html).toContain('<th>案</th>')
    expect(html).toMatch(/<td[^>]*>100<\/td>/)
  })

  it('コードの枠は、言語ごとに色分けし、言語の名前とコピーのボタンを付ける', async () => {
    // 色分けは、コードの枠を出すときに読む（0.6.1）。ここでは先に読んでおく
    await loadHighlight()
    const html = render(['```ts', 'const answer: number = 42 // 答え', '```'].join('\n'))
    expect(html).toContain('class="code-block"')
    expect(html).toContain('>ts</span>')
    expect(html).toContain('コピー')
    expect(html).toContain('hljs-keyword')
    expect(html).toContain('hljs-comment')
    // 言語が書かれていないコードは、色分けしない
    expect(render(['```', 'const x = 1', '```'].join('\n'))).not.toContain('hljs-keyword')
    // 知らない言語でも、落ちない
    expect(render(['```nosuchlang', 'x', '```'].join('\n'))).toContain('code-block')
  })

  it('生の HTML は、HTML として表示しない（タグは文字として出るだけで、要素にもスクリプトにもならない）', () => {
    const html = render(
      ['こんにちは <b>太字</b>', '', '<script>alert(1)</script>', '', '<img src="https://evil.example/x.png" onerror="alert(1)">', '', '<iframe src="https://evil.example"></iframe>', '', '<a href="https://evil.example" onclick="x()">押して</a>'].join('\n'),
    )
    // 要素は1つもできない。書かれたタグは、文字としてそのまま見える
    for (const tag of ['<script', '<img', '<iframe', '<b>', '<a ']) expect(html, tag).not.toContain(tag)
    expect(html).toContain('こんにちは &lt;b&gt;太字&lt;/b&gt;')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  })

  it('リンクは、その場では開かない要素にする。https でない宛先は、リンクにしない', () => {
    const html = render('[公式の案内](https://example.com/docs) と [危ない](javascript:alert(1)) と [手元](file:///C:/x) と [平文](http://example.com)')
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('<button type="button" class="link md-link" title="https://example.com/docs">公式の案内</button>')
    expect(html.match(/<button/g)).toHaveLength(1)
    // 宛先だけが書かれた行も、同じ扱い
    expect(render('https://example.com/a')).toContain('title="https://example.com/a"')
  })

  it('画像は読み込まない（外部への通信を起こさない）。代わりの文字を出す', () => {
    const html = render('![構成図](https://example.com/a.png)')
    expect(html).not.toContain('<img')
    expect(html).toContain('［画像：構成図］')
  })
})

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,4 +1,5 @@ export function a() {',
  ' const x = 1',
  '-const y = 2',
  '+const y = 3',
  '+const z = <b>4</b>',
  ' return x',
  '\\ No newline at end of file',
  'diff --git a/docs/new file.md b/docs/new file.md',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/docs/new file.md',
  '@@ -0,0 +1,2 @@',
  '+# 新しい文書',
  '+本文',
  'diff --git a/old.txt b/old.txt',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/old.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-さようなら',
  'diff --git a/src/before.ts b/src/after.ts',
  'similarity index 100%',
  'rename from src/before.ts',
  'rename to src/after.ts',
  'diff --git a/logo.png b/logo.png',
  'index 5555555..6666666 100644',
  'Binary files a/logo.png and b/logo.png differ',
  '',
].join('\n')

describe('差分を見る部品', () => {
  it('ファイルごとに分け、足した行と消した行を、行番号つきで読む', () => {
    const files = parseDiff(DIFF)
    expect(files.map((f) => [f.path, f.status, f.additions, f.deletions])).toEqual([
      ['src/a.ts', 'modified', 2, 1],
      ['docs/new file.md', 'added', 2, 0],
      ['old.txt', 'deleted', 0, 1],
      ['src/after.ts', 'renamed', 0, 0],
      ['logo.png', 'modified', 0, 0],
    ])
    expect(files[0].hunks[0].header).toBe('@@ -1,4 +1,5 @@ export function a() {')
    expect(files[0].hunks[0].lines).toEqual([
      { kind: 'ctx', text: 'const x = 1', oldNo: 1, newNo: 1 },
      { kind: 'del', text: 'const y = 2', oldNo: 2 },
      { kind: 'add', text: 'const y = 3', newNo: 2 },
      { kind: 'add', text: 'const z = <b>4</b>', newNo: 3 },
      { kind: 'ctx', text: 'return x', oldNo: 3, newNo: 4 },
      { kind: 'meta', text: '\\ No newline at end of file' },
    ])
    expect(files[3].oldPath).toBe('src/before.ts')
    expect(files[4].binary).toBe(true)
    expect(diffStat(files)).toEqual({ files: 5, additions: 4, deletions: 2 })
  })

  it('壊れた入力や、空の入力でも落ちない', () => {
    expect(parseDiff('')).toEqual([])
    expect(parseDiff('これは差分ではありません\n+x')).toEqual([])
    expect(parseDiff('diff --git a/x b/x\n@@ こわれた見出し @@\n+a')[0]).toMatchObject({ path: 'x', hunks: [] })
  })

  it('足した行と消した行を色分けして表示する。中身は文字として出す（HTML として解釈しない）', () => {
    const html = renderToStaticMarkup(createElement(DiffView, { diff: DIFF }))
    expect(html).toContain('5個のファイル ／ 足した行 4 ・消した行 2')
    expect(html).toContain('class="diff-line diff-add"')
    expect(html).toContain('class="diff-line diff-del"')
    expect(html).toContain('src/before.ts → src/after.ts')
    expect(html).toContain('テキストではないファイルです')
    expect(html).toContain('&lt;b&gt;4&lt;/b&gt;')
    expect(html).not.toContain('<b>4</b>')
    expect(renderToStaticMarkup(createElement(DiffView, { diff: '' }))).toContain('差分はありません')
  })
})
