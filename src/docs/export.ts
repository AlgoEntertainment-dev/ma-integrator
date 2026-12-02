import { colName, evaluate, formatCsv, isFormula, showValue, toNumber, type Rows } from './sheet'

// 文書と表の書き出し：.docx（Word）、.xlsx（Excel）、.csv。
// どちらも、中身は「XML のファイルを、zip にまとめたもの」。外の部品は使わず、要る分だけを、ここで作る
// （zip は、圧縮なしで入れる。Word も Excel も、それで開ける）。

const encoder = new TextEncoder()

// ---- zip（圧縮なし） ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** ファイルを、zip にまとめる（圧縮は、しない） */
export function zipStore(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const chunks: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const file of files) {
    const name = encoder.encode(file.name)
    const crc = crc32(file.data)
    const local = new Uint8Array(30 + name.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    // 名前は UTF-8
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 0, true)
    lv.setUint16(10, 0, true)
    lv.setUint16(12, 0x21, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, file.data.length, true)
    lv.setUint32(22, file.data.length, true)
    lv.setUint16(26, name.length, true)
    local.set(name, 30)
    chunks.push(local, file.data)

    const entry = new Uint8Array(46 + name.length)
    const cv = new DataView(entry.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, 0, true)
    cv.setUint16(14, 0x21, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, file.data.length, true)
    cv.setUint32(24, file.data.length, true)
    cv.setUint16(28, name.length, true)
    cv.setUint32(42, offset, true)
    entry.set(name, 46)
    central.push(entry)
    offset += local.length + file.data.length
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  const out = new Uint8Array(offset + centralSize + 22)
  let at = 0
  for (const part of [...chunks, ...central, end]) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** XML に入れる文字にする（XML に入れられない制御文字は、除く） */
export const xml = (text: string): string =>
  text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const xmlFile = (name: string, body: string): { name: string; data: Uint8Array } => ({ name, data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}`) })

// ---- Markdown を、段落の並びに読む（書き出しに要る分だけ） ----

export interface Span {
  text: string
  bold?: boolean
  italic?: boolean
  code?: boolean
}

export type Block =
  | { kind: 'heading'; level: number; spans: Span[] }
  | { kind: 'paragraph'; spans: Span[] }
  | { kind: 'item'; depth: number; marker: string; spans: Span[] }
  | { kind: 'code'; lines: string[] }
  | { kind: 'quote'; spans: Span[] }
  | { kind: 'table'; rows: Span[][][] }
  | { kind: 'rule' }

/** 行の中の飾り（**太字**、*斜体*、`コード`、[文字](宛先)）を読む */
export function inlineSpans(text: string): Span[] {
  const out: Span[] = []
  const push = (span: Span): void => {
    if (span.text) out.push(span)
  }
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*|__[^_]+__)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(!?\[[^\]]*\]\([^)\s]+\))/
  let rest = text
  for (;;) {
    const m = pattern.exec(rest)
    if (!m) break
    push({ text: rest.slice(0, m.index) })
    const hit = m[0]
    if (m[1]) push({ text: hit.slice(1, -1), code: true })
    else if (m[2]) push({ text: hit.slice(2, -2), bold: true })
    else if (m[3]) push({ text: hit.slice(1, -1), italic: true })
    else {
      // リンクは、文字と、宛先を、そのまま並べる
      const link = /^!?\[([^\]]*)\]\(([^)\s]+)\)$/.exec(hit)!
      push({ text: link[1] && link[1] !== link[2] ? `${link[1]}（${link[2]}）` : link[2] })
    }
    rest = rest.slice(m.index + hit.length)
  }
  push({ text: rest })
  return out
}

const tableCells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())

export function markdownBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let paragraph: string[] = []
  const flush = (): void => {
    if (paragraph.length > 0) blocks.push({ kind: 'paragraph', spans: inlineSpans(paragraph.join(' ')) })
    paragraph = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = /^\s*(```|~~~)/.exec(line)
    if (fence) {
      flush()
      const code: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) code.push(lines[i++])
      blocks.push({ kind: 'code', lines: code })
      continue
    }
    if (!line.trim()) {
      flush()
      continue
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line)
    if (heading) {
      flush()
      blocks.push({ kind: 'heading', level: heading[1].length, spans: inlineSpans(heading[2]) })
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush()
      blocks.push({ kind: 'rule' })
      continue
    }
    // 表：「| a | b |」の次の行が、「|---|---|」
    if (line.includes('|') && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '')) {
      flush()
      const rows = [tableCells(line)]
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(tableCells(lines[i++]))
      i--
      blocks.push({ kind: 'table', rows: rows.map((r) => r.map(inlineSpans)) })
      continue
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (item) {
      flush()
      const depth = Math.min(4, Math.floor(item[1].replace(/\t/g, '  ').length / 2))
      blocks.push({ kind: 'item', depth, marker: /\d/.test(item[2]) ? item[2].replace(')', '.') : '•', spans: inlineSpans(item[3]) })
      continue
    }
    const quote = /^\s*>\s?(.*)$/.exec(line)
    if (quote) {
      flush()
      blocks.push({ kind: 'quote', spans: inlineSpans(quote[1]) })
      continue
    }
    paragraph.push(line.trim())
  }
  flush()
  return blocks
}

// ---- .docx ----

const HEADING_SIZE = [36, 30, 26, 24, 22, 22]

function runXml(span: Span, extra = ''): string {
  const props = `${span.bold ? '<w:b/>' : ''}${span.italic ? '<w:i/>' : ''}${span.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:shd w:val="clear" w:color="auto" w:fill="EEEEEE"/>' : ''}${extra}`
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${xml(span.text)}</w:t></w:r>`
}

const paragraphXml = (spans: Span[], props = '', runExtra = ''): string => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${spans.map((s) => runXml(s, runExtra)).join('')}</w:p>`

function blockXml(block: Block): string {
  switch (block.kind) {
    case 'heading':
      return paragraphXml(block.spans, `<w:pStyle w:val="Heading${Math.min(block.level, 6)}"/>`)
    case 'paragraph':
      return paragraphXml(block.spans)
    case 'item':
      return paragraphXml([{ text: `${block.marker} ` }, ...block.spans], `<w:spacing w:after="40"/><w:ind w:left="${360 * (block.depth + 1)}" w:hanging="300"/>`)
    case 'quote':
      return paragraphXml(block.spans, '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="BBBBBB"/></w:pBdr><w:ind w:left="240"/>', '<w:color w:val="555555"/>')
    case 'code':
      return (block.lines.length > 0 ? block.lines : ['']).map((line) => paragraphXml([{ text: line, code: true }], '<w:spacing w:after="0"/><w:shd w:val="clear" w:color="auto" w:fill="F4F4F4"/>')).join('') + '<w:p/>'
    case 'rule':
      return '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="999999"/></w:pBdr></w:pPr></w:p>'
    case 'table': {
      const width = block.rows.reduce((n, r) => Math.max(n, r.length), 0)
      const border = (side: string): string => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`
      const rows = block.rows
        .map((row, r) => {
          const cells = Array.from({ length: width }, (_, c) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>${r === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="EEEEEE"/>' : ''}</w:tcPr>${paragraphXml(row[c] ?? [], '<w:spacing w:after="0"/>', r === 0 ? '<w:b/>' : '')}</w:tc>`)
          return `<w:tr>${cells.join('')}</w:tr>`
        })
        .join('')
      return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders></w:tblPr>${rows}</w:tbl><w:p/>`
    }
  }
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'

/** Markdown の文書を、Word のファイル（.docx）にする */
export function markdownToDocx(title: string, markdown: string): Uint8Array {
  const body = markdownBlocks(markdown).map(blockXml).join('')
  const styles = `<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Yu Gothic" w:cs="Calibri"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="ja-JP"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${HEADING_SIZE.map(
    (size, i) =>
      `<w:style w:type="paragraph" w:styleId="Heading${i + 1}"><w:name w:val="heading ${i + 1}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="${i === 0 ? 320 : 240}" w:after="120"/><w:outlineLvl w:val="${i}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`,
  ).join('')}</w:styles>`
  return zipStore([
    xmlFile(
      '[Content_Types].xml',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>',
    ),
    xmlFile(
      '_rels/.rels',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>',
    ),
    xmlFile(
      'docProps/core.xml',
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xml(title)}</dc:title></cp:coreProperties>`,
    ),
    xmlFile('word/document.xml', `<w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`),
    xmlFile('word/styles.xml', styles),
    xmlFile('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'),
  ])
}

// ---- .xlsx ----

/** シートの名前に使えない文字を除く（31字まで） */
const sheetName = (title: string): string => title.replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || 'Sheet1'

/** 表を、Excel のファイル（.xlsx）にする。式は、式のまま入れる（計算した値も、添える） */
export function sheetToXlsx(title: string, rows: Rows): Uint8Array {
  const values = evaluate(rows)
  const sheetRows = rows
    .map((row, r) => {
      const cells = row
        .map((raw, c) => {
          const ref = `${colName(c)}${r + 1}`
          const style = r === 0 ? ' s="1"' : ''
          if (isFormula(raw)) {
            const v = values[r][c]
            return typeof v === 'number' ? `<c r="${ref}"${style}><f>${xml(raw.slice(1))}</f><v>${v}</v></c>` : `<c r="${ref}"${style}><f>${xml(raw.slice(1))}</f></c>`
          }
          if (raw === '') return ''
          const n = toNumber(raw)
          // 「1,200」や「12%」のように、書き方に意味があるものは、文字のまま入れる
          if (n !== null && /^[-+]?(\d+\.?\d*|\.\d+)$/.test(raw.trim())) return `<c r="${ref}"${style}><v>${n}</v></c>`
          return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xml(raw)}</t></is></c>`
        })
        .join('')
      return `<row r="${r + 1}">${cells}</row>`
    })
    .join('')
  const main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
  return zipStore([
    xmlFile(
      '[Content_Types].xml',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
    ),
    xmlFile('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    xmlFile('xl/workbook.xml', `<workbook ${main} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(sheetName(title))}" sheetId="1" r:id="rId1"/></sheets><calcPr fullCalcOnLoad="1"/></workbook>`),
    xmlFile(
      'xl/_rels/workbook.xml.rels',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    ),
    xmlFile(
      'xl/styles.xml',
      `<styleSheet ${main}><fonts count="2"><font><sz val="11"/><name val="Yu Gothic"/></font><font><b/><sz val="11"/><name val="Yu Gothic"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`,
    ),
    xmlFile('xl/worksheets/sheet1.xml', `<worksheet ${main}><sheetData>${sheetRows}</sheetData></worksheet>`),
  ])
}

/** 表を、CSV にする（式は、計算した値にする。Excel で文字が化けないように、頭に印（BOM）を付ける） */
export function sheetToCsv(rows: Rows): string {
  const values = evaluate(rows)
  return '\uFEFF' + formatCsv(values.map((row) => row.map(showValue)))
}

/** 表を、Markdown の表にする（文書に貼る・印刷する・AI に見せるとき用） */
export function sheetToMarkdown(rows: Rows): string {
  if (rows.length === 0) return ''
  const values = evaluate(rows).map((row) => row.map((v) => showValue(v).replace(/\|/g, '\\|').replace(/\n/g, ' ')))
  const width = values.reduce((n, r) => Math.max(n, r.length), 0)
  const line = (row: string[]): string => `| ${Array.from({ length: width }, (_, c) => row[c] ?? '').join(' | ')} |`
  return [line(values[0]), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...values.slice(1).map(line)].join('\n')
}
