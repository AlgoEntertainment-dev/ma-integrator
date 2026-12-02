import { describe, expect, it } from 'vitest'
import { DOC_LIMITS, createDoc, docFileName, lineDiff, nextDocId, replaceOnce, restoreDoc, updateDoc, versionsOf, type Doc } from './docs'
import { CYCLE, ERROR, addTotalRow, colName, evaluate, formatCsv, parseCsv, sortRows, toNumber } from './sheet'
import { crc32, inlineSpans, markdownBlocks, markdownToDocx, sheetToCsv, sheetToMarkdown, sheetToXlsx, zipStore } from './export'

// 文書と表の、計算の部分（版の履歴、表の計算と並べ替え、書き出し）。

const make = (content = '# 題\n\n本文'): Doc => {
  const made = createDoc([], { kind: 'doc', title: '  計画  書 ', content, by: '席1', now: 1000 })
  if (!made.ok) throw new Error(made.error)
  return made.doc
}

describe('文書：作る・直す・戻す', () => {
  it('番号は d1 から。題名は、整える', () => {
    const doc = make()
    expect(doc).toMatchObject({ id: 'd1', kind: 'doc', title: '計画 書', rev: 1, by: '席1', history: [] })
    expect(nextDocId([doc, { ...doc, id: 'd7' }])).toBe('d8')
  })

  it('直すたびに、前の版が、履歴に残る。変わっていなければ、版は増えない', () => {
    const doc = make()
    expect(updateDoc(doc, { content: doc.content, by: 'あなた', now: 2000 })).toEqual({ ok: false, error: 'no_change' })
    const second = updateDoc(doc, { content: '# 題\n\n直した本文', by: 'あなた', now: 2000 })
    expect(second.ok && second.doc).toMatchObject({ rev: 2, by: 'あなた', content: '# 題\n\n直した本文', updatedAt: 2000 })
    expect(second.ok && second.doc.history).toEqual([{ rev: 1, title: '計画 書', content: '# 題\n\n本文', by: '席1', at: 1000 }])
    // 題名だけを変えても、版になる
    const third = second.ok ? updateDoc(second.doc, { title: '新しい題', by: '席2', now: 3000 }) : second
    expect(third.ok && third.doc).toMatchObject({ rev: 3, title: '新しい題', content: '# 題\n\n直した本文' })
    expect(third.ok && versionsOf(third.doc).map((v) => [v.rev, v.by])).toEqual([
      [3, '席2'],
      [2, 'あなた'],
      [1, '席1'],
    ])
  })

  it('前の版に戻す：戻したことも、新しい版として残る（あいだの版は、消えない）', () => {
    const second = updateDoc(make(), { content: '2つ目', by: '席1', now: 2000 })
    if (!second.ok) throw new Error('x')
    const back = restoreDoc(second.doc, 1, 'あなた', 3000)
    expect(back.ok && back.doc).toMatchObject({ rev: 3, content: '# 題\n\n本文', by: 'あなた' })
    expect(back.ok && back.doc.history.map((v) => v.rev)).toEqual([1, 2])
    expect(restoreDoc(second.doc, 9, 'あなた', 3000)).toEqual({ ok: false, error: 'not_found' })
  })

  it('大きすぎるもの・多すぎるものは、断る。履歴は、上限まで', () => {
    expect(createDoc([], { kind: 'doc', title: 'x', content: 'あ'.repeat(DOC_LIMITS.maxChars + 1), by: 'a', now: 1 })).toEqual({ ok: false, error: 'too_large' })
    const many = Array.from({ length: DOC_LIMITS.maxDocs }, (_, i) => ({ ...make(), id: `d${i + 1}` }))
    expect(createDoc(many, { kind: 'doc', title: 'x', content: 'y', by: 'a', now: 1 })).toEqual({ ok: false, error: 'too_many' })
    let doc = make('0')
    for (let i = 1; i <= DOC_LIMITS.maxHistory + 5; i++) {
      const next = updateDoc(doc, { content: String(i), by: 'a', now: i })
      if (next.ok) doc = next.doc
    }
    expect(doc.history).toHaveLength(DOC_LIMITS.maxHistory)
    expect(doc.history.at(-1)!.content).toBe(String(DOC_LIMITS.maxHistory + 4))
  })

  it('一部だけを書き換える：ちょうど1か所にあるときだけ', () => {
    expect(replaceOnce('あいうえお', 'いう', 'X')).toEqual({ ok: true, content: 'あXえお' })
    expect(replaceOnce('あいあい', 'あ', 'X')).toEqual({ ok: false, error: 'find_ambiguous' })
    expect(replaceOnce('あい', 'う', 'X')).toEqual({ ok: false, error: 'find_missing' })
    expect(replaceOnce('あい', '', 'X')).toEqual({ ok: false, error: 'bad_input' })
  })

  it('ファイルの名前に使えない文字は、除く', () => {
    expect(docFileName('売上: 2026/11 "最終"?', 'xlsx')).toBe('売上 2026 11 最終.xlsx')
    expect(docFileName('  ', 'md')).toBe('document.md')
  })
})

describe('文書：版の違い（行ごと）', () => {
  const kinds = (rows: { kind: string; text: string }[]): string[] => rows.map((r) => `${r.kind === 'same' ? ' ' : r.kind === 'add' ? '+' : '-'}${r.text}`)

  it('同じ行は、そのまま。違う行は、消した・足した、として出す', () => {
    expect(kinds(lineDiff('a\nb\nc\nd', 'a\nB\nc\nd\ne'))).toEqual([' a', '-b', '+B', ' c', ' d', '+e'])
    expect(kinds(lineDiff('a\nb', 'a\nb'))).toEqual([' a', ' b'])
    expect(kinds(lineDiff('', 'x'))).toEqual(['-', '+x'])
    // まん中に足した・消した
    expect(kinds(lineDiff('1\n2\n3\n4\n5', '1\n3\n4\n4.5\n5'))).toEqual([' 1', '-2', ' 3', ' 4', '+4.5', ' 5'])
  })

  it('大きすぎる文書どうしは、行ごとに比べず、全部を、消した・足した、として出す（止まらない）', () => {
    const before = Array.from({ length: 2100 }, (_, i) => `旧${i}`).join('\n')
    const after = Array.from({ length: 2100 }, (_, i) => `新${i}`).join('\n')
    const rows = lineDiff(`頭\n${before}\n尻`, `頭\n${after}\n尻`)
    expect(rows).toHaveLength(2 + 4200)
    expect(rows[0]).toEqual({ kind: 'same', text: '頭' })
    expect(rows.at(-1)).toEqual({ kind: 'same', text: '尻' })
    expect(rows.filter((r) => r.kind === 'del')).toHaveLength(2100)
  })
})

describe('表：CSV の読み書き', () => {
  it('"…" で囲んだセル、セルの中の , と改行と "、行の終わりの違い', () => {
    const rows = parseCsv('\uFEFF名前,メモ\r\n"山田, 太郎","1行目\n2行目"\n"彼は ""はい"" と言った",\n')
    expect(rows).toEqual([
      ['名前', 'メモ'],
      ['山田, 太郎', '1行目\n2行目'],
      ['彼は "はい" と言った', ''],
    ])
    expect(parseCsv(formatCsv(rows))).toEqual(rows)
    expect(parseCsv('')).toEqual([])
    // 式のかっこの中の , は、区切りにしない。書き出すときは、囲む
    expect(parseCsv('a,=ROUND(B2/C2,2),=SUM(A1,(B1+1),2),z\n=SUM(A1,B1\nx,y')).toEqual([['a', '=ROUND(B2/C2,2)', '=SUM(A1,(B1+1),2)', 'z'], ['=SUM(A1,B1'], ['x', 'y']])
    expect(formatCsv([['=ROUND(B2/C2,2)', 'x']])).toBe('"=ROUND(B2/C2,2)",x\n')
  })

  it('列の名前と、数の読み方', () => {
    expect([0, 25, 26, 27, 51].map(colName)).toEqual(['A', 'Z', 'AA', 'AB', 'AZ'])
    expect(toNumber('1,200')).toBe(1200)
    expect(toNumber('¥300')).toBe(300)
    expect(toNumber('12%')).toBeCloseTo(0.12)
    expect(toNumber('-3.5')).toBe(-3.5)
    expect(toNumber('3個')).toBeNull()
    expect(toNumber('')).toBeNull()
    expect(toNumber('2026-11-18')).toBeNull()
  })
})

describe('表：計算', () => {
  const rows = parseCsv(['品物,単価,数,小計', 'りんご,120,3,=B2*C2', 'みかん,"1,000",2,=B3*C3', 'メモだけ,,,', '合計,,=SUM(C2:C4),=SUM(D2:D4)'].join('\n'))

  it('四則・セルの名前・範囲・合計', () => {
    const v = evaluate(rows)
    expect(v[1][3]).toBe(360)
    expect(v[2][3]).toBe(2000)
    expect(v[4][2]).toBe(5)
    expect(v[4][3]).toBe(2360)
    // 式でないセルは、そのまま
    expect(v[0][0]).toBe('品物')
    expect(v[2][1]).toBe('1,000')
  })

  it('平均・最小・最大・数える・丸める・かっこ・負の数', () => {
    const v = evaluate(parseCsv(['1,2,3,文字,', '=AVERAGE(A1:C1),=MIN(A1:C1),=MAX(A1:E1),=COUNT(A1:E1),=ROUND(10/3,2)', '=(A1+B1)*-C1,=sum(a1:c1)/2,=0.1+0.2,=SUM(A1,B1,10),=A1+E1'].join('\n')))
    expect(v[1]).toEqual([2, 1, 3, 3, 3.33])
    expect(v[2]).toEqual([-9, 3, 0.3, 13, 1])
  })

  it('計算できない式は #ERR、回る式は #CYCLE（アプリは、止まらない）', () => {
    const v = evaluate(parseCsv(['文字,=A1+1,=1/0,=NOPE(1),=1+,=A2', '=B2,=A2,=alert(1),=A1:B1,="x"'].join('\n')))
    expect(v[0].slice(1, 5)).toEqual([ERROR, ERROR, ERROR, ERROR])
    expect(v[1][0]).toBe(CYCLE)
    expect(v[1][1]).toBe(CYCLE)
    expect(v[0][5]).toBe(CYCLE)
    expect(v[1].slice(2)).toEqual([ERROR, ERROR, ERROR])
  })

  it('並べ替え：見出しと、いちばん下の合計の行は、動かさない。同じ行を指す式は、付いてくる', () => {
    const sorted = sortRows(rows, 3, 'desc')
    expect(sorted.map((r) => r[0])).toEqual(['品物', 'みかん', 'りんご', 'メモだけ', '合計'])
    // みかんの小計の式は、新しい行（2行目）を指す
    expect(sorted[1][3]).toBe('=B2*C2')
    expect(sorted[2][3]).toBe('=B3*C3')
    expect(evaluate(sorted)[4][3]).toBe(2360)
    // 昇順。空のセルは、いつも最後。文字の列は、文字の順
    expect(sortRows(rows, 3, 'asc').map((r) => r[0])).toEqual(['品物', 'りんご', 'みかん', 'メモだけ', '合計'])
    expect(sortRows(rows, 0, 'asc').map((r) => r[0])).toEqual(['品物', 'みかん', 'メモだけ', 'りんご', '合計'])
  })

  it('合計の行を足す：数の列にだけ、=SUM を入れる', () => {
    const plain = parseCsv('品物,単価,数\nりんご,120,3\nみかん,80,')
    const withTotal = addTotalRow(plain, '合計')
    expect(withTotal[3]).toEqual(['合計', '=SUM(B2:B3)', '=SUM(C2:C3)'])
    expect(evaluate(withTotal)[3]).toEqual(['合計', 200, 3])
    // 見出ししか無い表・数の無い表には、足さない
    expect(addTotalRow(parseCsv('a,b'), '合計')).toEqual([['a', 'b']])
    expect(addTotalRow(parseCsv('a,b\nx,y'), '合計')).toHaveLength(2)
  })
})

/** zip を読む（テスト用。圧縮なしのものだけ） */
function unzip(data: Uint8Array): Record<string, string> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const out: Record<string, string> = {}
  let at = 0
  while (view.getUint32(at, true) === 0x04034b50) {
    const size = view.getUint32(at + 18, true)
    const nameLength = view.getUint16(at + 26, true)
    const name = new TextDecoder().decode(data.slice(at + 30, at + 30 + nameLength))
    const body = data.slice(at + 30 + nameLength, at + 30 + nameLength + size)
    expect(view.getUint32(at + 14, true)).toBe(crc32(body))
    out[name] = new TextDecoder().decode(body)
    at += 30 + nameLength + size
  }
  return out
}

describe('書き出し', () => {
  it('zip：入れたファイルが、そのまま取り出せる。CRC は、よく知られた値と合う', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
    const files = unzip(zipStore([{ name: 'a/日本語.txt', data: new TextEncoder().encode('こんにちは') }, { name: 'b.xml', data: new TextEncoder().encode('<x/>') }]))
    expect(files).toEqual({ 'a/日本語.txt': 'こんにちは', 'b.xml': '<x/>' })
  })

  it('Markdown を、段落に読む：見出し・箇条書き・表・コード・引用・飾り', () => {
    const blocks = markdownBlocks(['# 題', '', '本文の**太字**と`code`と[リンク](https://example.com)。', '続きの行', '', '- 一つ目', '  - 入れ子', '1. 番号', '', '| a | b |', '|---|---|', '| 1 | 2 |', '', '```ts', 'const x = 1', '```', '> 引用', '---'].join('\n'))
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'item', 'item', 'item', 'table', 'code', 'quote', 'rule'])
    expect(blocks[1]).toMatchObject({ spans: [{ text: '本文の' }, { text: '太字', bold: true }, { text: 'と' }, { text: 'code', code: true }, { text: 'と' }, { text: 'リンク（https://example.com）' }, { text: '。 続きの行' }] })
    expect(blocks[3]).toMatchObject({ depth: 1, marker: '•' })
    expect(blocks[4]).toMatchObject({ marker: '1.' })
    expect(blocks[5]).toMatchObject({ rows: [[[{ text: 'a' }], [{ text: 'b' }]], [[{ text: '1' }], [{ text: '2' }]]] })
    expect(blocks[6]).toEqual({ kind: 'code', lines: ['const x = 1'] })
    expect(inlineSpans('a_b_c と *斜体*')).toContainEqual({ text: '斜体', italic: true })
  })

  it('.docx：Word の決まりのファイルが、そろっている。本文の文字は、XML として安全に入る', () => {
    const files = unzip(markdownToDocx('題 <1>', '# 見出し\n\n本文 <script>alert(1)</script> & "引用"\n\n| a | b |\n|---|---|\n| 1 | 2 |'))
    expect(Object.keys(files)).toEqual(['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml', 'word/document.xml', 'word/styles.xml', 'word/_rels/document.xml.rels'])
    const doc = files['word/document.xml']
    expect(doc).toContain('<w:pStyle w:val="Heading1"/>')
    expect(doc).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;引用&quot;')
    expect(doc).not.toContain('<script>')
    expect(doc).toContain('<w:tbl>')
    expect(files['docProps/core.xml']).toContain('題 &lt;1&gt;')
  })

  it('.xlsx：数は数として、式は式のまま（計算した値も添える）、文字は文字として入る', () => {
    const rows = parseCsv('品物,単価\nりんご,120\nみかん,"1,000"\n合計,=SUM(B2:B3)')
    const files = unzip(sheetToXlsx('売上/11月', rows))
    const sheet = files['xl/worksheets/sheet1.xml']
    expect(sheet).toContain('<c r="B2"><v>120</v></c>')
    expect(sheet).toContain('<c r="B3" t="inlineStr"><is><t xml:space="preserve">1,000</t></is></c>')
    expect(sheet).toContain('<c r="B4"><f>SUM(B2:B3)</f><v>1120</v></c>')
    expect(sheet).toContain('<c r="A1" s="1" t="inlineStr">')
    expect(files['xl/workbook.xml']).toContain('name="売上 11月"')
  })

  it('.csv と、Markdown の表：式は、計算した値にする', () => {
    const rows = parseCsv('a,b\n1,2\n=A2+B2,"x|y"')
    expect(sheetToCsv(rows)).toBe('\uFEFFa,b\n1,2\n3,x|y\n')
    expect(sheetToMarkdown(rows)).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | x\\|y |')
  })
})
