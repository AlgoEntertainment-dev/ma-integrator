// OSS のライセンスの全文を集めて、1つのファイル（THIRD-PARTY-NOTICES.txt）の中身にする部品。
//
// - 部品のフォルダーの、いちばん上にあるライセンスの文書（LICENSE・COPYING・NOTICE・COPYRIGHT など）を読む
// - 同じ文書は、1回だけ入れる。その前に、当てはまる部品の名前と版を並べる
// - 文書が入っていない部品は、先頭に並べる（著作権の表示を、こちらで作ることはしない）
//
// ファイルは、4つのかたまりでできている（■ で始まる行が、かたまりの始まり）。0.6.48 から、部品ではないデータ（models.dev の一覧など）の
// かたまりを、いちばん後ろに足せる。
// cargo が無いところでは、Rust 側のかたまりを作れないので、前に作ったものを、そのまま使う。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const NPM_LABEL = '画面側（npm）'
export const RUST_LABEL = 'Rust 側（crates.io）'

const NONE_TITLE = '■ ライセンスの文書が入っていない部品 ／ '
const TEXTS_TITLE = '■ ライセンスの全文 ／ '
const DATA_TITLE = '■ アプリに入れているデータ（部品ではないもの）'
const LINE = '='.repeat(80)
const PENDING = 'まだ作っていません'

/** ライセンスの文書らしい名前（LICENSE・LICENCE・COPYING・NOTICE・COPYRIGHT・UNLICENSE。大文字と小文字、前や後ろに付く語は問わない） */
const WORD = /^(.+[-_.])?(licen[sc]es?|unlicense|copying|copyright|notices?|thirdpartynotices?)([-_.].+)?$/i
/** プログラムや設定のファイル（license.rs など）は、文書ではない */
const CODE = /\.(rs|js|mjs|cjs|jsx|ts|mts|cts|tsx|json|toml|ya?ml|py|c|h|cc|cpp|go|sh|lock|map)$/i

export function isLicenseFileName(name) {
  return !name.startsWith('.') && WORD.test(name) && !CODE.test(name)
}

/** 文書を、UTF-8 として読む。UTF-8 でなければ、Latin-1 として読む（古い文書の © など） */
export function decodeText(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return new TextDecoder('latin1').decode(buffer)
  }
}

/** 改行を LF にそろえ、行の終わりの空白と、前後の空行を取る（OS が違っても、同じ文書は同じになるように） */
export function normalizeText(text) {
  return text
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '')
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

/** 部品のフォルダーから、ライセンスの文書を読む。extra は、部品が自分で指したファイル（Cargo.toml の license-file） */
export function readLicenseTexts(dir, extra = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const files = new Set(extra)
  for (const entry of entries) {
    if (!isLicenseFileName(entry.name)) continue
    if (entry.isFile()) files.add(entry.name)
    // LICENSES フォルダーにまとめてある部品もある（中のファイルは、どれもライセンスの文書）
    else if (entry.isDirectory()) for (const inner of readdirSync(join(dir, entry.name), { withFileTypes: true })) if (inner.isFile()) files.add(`${entry.name}/${inner.name}`)
  }
  const texts = []
  for (const file of [...files].sort(compare)) {
    let text
    try {
      text = normalizeText(decodeText(readFileSync(join(dir, file))))
    } catch {
      continue
    }
    if (text) texts.push({ file, text })
  }
  return texts
}

/**
 * 部品ごとの文書を集めて、同じ文書を1つにまとめる。
 * packages は { name, version, license, dir, licenseFile? } の並び。並びの順は、そのまま使う（いつも同じ結果になる）。
 * 戻り値：groups は { text, uses: [{ name, version, file }] }、none は 文書が無かった部品
 */
export function collectNotices(packages, read = readLicenseTexts) {
  const groups = new Map()
  const none = []
  for (const { name, version, license, dir, licenseFile } of packages) {
    const texts = read(dir, licenseFile ? [licenseFile] : [])
    if (!texts.length) none.push({ name, version, license })
    for (const { file, text } of texts) {
      if (!groups.has(text)) groups.set(text, { text, uses: [] })
      groups.get(text).uses.push({ name, version, file })
    }
  }
  return { groups: [...groups.values()], none }
}

/** 片方の側（npm か Rust）の、2つのかたまり（文書が無い部品の一覧と、全文）を作る */
export function renderSide(label, { groups, none }) {
  const covered = new Set(groups.flatMap((g) => g.uses.map((u) => `${u.name} ${u.version}`)))
  return {
    none: [
      `${NONE_TITLE}${label}：${none.length}件`,
      '',
      ...(none.length
        ? [
            '次の部品は、配られている中身に、ライセンスの文書が入っていませんでした。',
            '部品が自分で知らせているライセンスの種類だけを書きます（著作権の表示は、それぞれの部品の配布元にあります）。',
            '',
            ...none.map((p) => `  ${p.name} ${p.version}（${p.license}）`),
          ]
        : ['（ありません）']),
      '',
      '',
    ].join('\n'),
    texts: [
      `${TEXTS_TITLE}${label}：部品 ${covered.size}件、文書 ${groups.length}種類`,
      '',
      ...groups.flatMap((g) => [LINE, `次の部品に付いていた文書（${g.uses.length}件）`, ...g.uses.map((u) => `  ${u.name} ${u.version}（${u.file}）`), LINE, '', g.text, '']),
      '',
    ].join('\n'),
  }
}

/** cargo が無くて、前に作ったものも無いときの、Rust 側のかたまり（うそを書かず、「まだ」と書く） */
export function pendingSide(label) {
  const body = ['', 'cargo が無いところで作ったので、ここは、まだ入っていません。', 'cargo があるところで、npm run licenses を動かしてください。', '', ''].join('\n')
  return { none: `${NONE_TITLE}${label}：${PENDING}\n${body}`, texts: `${TEXTS_TITLE}${label}：${PENDING}\n${body}` }
}

export function isPending(side) {
  return side.texts.split('\n', 1)[0].endsWith(`：${PENDING}`)
}

const HEADER = [
  'このアプリに入っている OSS の、ライセンスの全文',
  LINE,
  '',
  'このアプリは、公開されている部品（OSS）を使っています。',
  'このファイルには、それぞれの部品に付いていたライセンスの文書（著作権の表示をふくむ）を、そのまま入れてあります。',
  '',
  '- 同じ文書は、1回だけ入れて、その前に、当てはまる部品の名前と版（かっこの中は、もとのファイルの名前）を並べています。',
  '- ライセンスの文書が入っていなかった部品は、このすぐ下に並べています。',
  '- 名前・版・ライセンスの種類だけの短い一覧は、THIRD-PARTY-LICENSES.md にあります。',
  '- このファイルは、npm run licenses で自動で作っています（手で書き換えないこと）。',
  '',
  '',
].join('\n')

/** ファイルの中身を組み立てる。文書が無い部品の一覧を先に、全文を後ろに置く */
export function joinNotices(npm, rust, data = '') {
  return HEADER + npm.none + rust.none + npm.texts + rust.texts + data
}

/**
 * 部品ではないデータ（0.6.48：AI のサービスの一覧のもとの models.dev。MIT ライセンス）のかたまり。
 * items は { name, source, text }。text は、データに付いてきた著作権の表示とライセンスの文
 */
export function renderData(items) {
  if (!items.length) return ''
  return [
    `${DATA_TITLE}：${items.length}件`,
    '',
    ...items.flatMap((d) => [LINE, d.name, `  もと：${d.source}`, LINE, '', d.text, '']),
    '',
  ].join('\n')
}

/** ファイルの中身を、4つのかたまり（と、あればデータのかたまり）に分ける。形が違えば null */
export function splitNotices(text) {
  const dataAt = text.indexOf(`\n${DATA_TITLE}`) + 1
  const data = dataAt > 0 ? text.slice(dataAt) : ''
  text = dataAt > 0 ? text.slice(0, dataAt) : text
  const starts = [NONE_TITLE + NPM_LABEL, NONE_TITLE + RUST_LABEL, TEXTS_TITLE + NPM_LABEL, TEXTS_TITLE + RUST_LABEL].map((title) => text.indexOf(`\n${title}`) + 1)
  if (starts.some((at, i) => at <= (i ? starts[i - 1] : 0))) return null
  const [npmNone, rustNone, npmTexts, rustTexts] = starts.map((at, i) => text.slice(at, starts[i + 1] ?? text.length))
  return { npm: { none: npmNone, texts: npmTexts }, rust: { none: rustNone, texts: rustTexts }, data }
}

/** かたまりの中に、その部品（名前と版）の行があるか */
export function mentions(block, name, version) {
  return block.includes(`\n  ${name} ${version}（`)
}
