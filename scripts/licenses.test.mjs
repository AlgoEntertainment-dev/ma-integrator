import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { NPM_LABEL, RUST_LABEL, collectNotices, decodeText, isLicenseFileName, isPending, joinNotices, mentions, normalizeText, pendingSide, renderData, renderSide, splitNotices } from './lib/licenses-notices.mjs'
import { dataNotices, npmLicenses, npmNotices } from './licenses.mjs'

// Windows で取り出すと、改行が CRLF になっていることがあるので、LF にそろえて読む
const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')

describe('OSS の一覧（自動で作る）', () => {
  const data = JSON.parse(read('src/licenses.json'))

  it('画面側の部品の一覧は、package-lock.json と合っている（古いままなら、npm run licenses を動かす）', () => {
    expect(data.npm).toEqual(npmLicenses(JSON.parse(read('package-lock.json'))))
  })

  it('開発のときだけ使う部品は入れず、アプリに入る部品は入っている', () => {
    const names = data.npm.map((p) => p.name)
    for (const name of ['react', 'react-dom', 'react-markdown', 'zustand', '@tauri-apps/api']) expect(names).toContain(name)
    for (const name of ['vitest', 'vite', 'typescript']) expect(names).not.toContain(name)
  })

  it('Rust 側の部品も入っていて、どの部品にも、名前・版・ライセンスがある', () => {
    const names = data.rust.map((p) => p.name)
    for (const name of ['tauri', 'serde', 'reqwest']) expect(names).toContain(name)
    expect(names).not.toContain('multi-ai-chat')
    for (const p of [...data.npm, ...data.rust]) {
      expect(p.name).toBeTruthy()
      expect(p.version).toMatch(/^\d/)
      expect(p.license).toBeTruthy()
    }
  })

  it('配布物に入れる一覧（THIRD-PARTY-LICENSES.md）は、同じ中身から作ってある', () => {
    const md = read('THIRD-PARTY-LICENSES.md')
    expect(md).toContain(`## 画面側（npm）：${data.npm.length}件`)
    expect(md).toContain(`## Rust 側（crates.io）：${data.rust.length}件`)
    expect(md).toContain('| react |')
    expect(md).toContain('THIRD-PARTY-NOTICES.txt')
  })

  it('一覧と、ライセンスの全文の、両方を配布物に入れる', () => {
    expect(JSON.parse(read('src-tauri/tauri.conf.json')).bundle.resources).toEqual({
      '../THIRD-PARTY-LICENSES.md': 'THIRD-PARTY-LICENSES.md',
      '../THIRD-PARTY-NOTICES.txt': 'THIRD-PARTY-NOTICES.txt',
    })
  })
})

describe('ライセンスの全文を集める部品', () => {
  it('ライセンスの文書の名前を見分ける（大文字と小文字、前や後ろに付く語は問わない）', () => {
    for (const name of ['LICENSE', 'license', 'LICENCE', 'LICENSE.md', 'license.txt', 'LICENSE-MIT', 'LICENSE-APACHE', 'LICENSE_APACHE-2.0', 'license-apache-2.0', 'LICENSE.BSD-3-Clause', 'MIT-LICENSE.txt', 'COPYING', 'COPYING.LESSER', 'NOTICE', 'NOTICES.md', 'THIRDPARTYNOTICES', 'COPYRIGHT', 'COPYRIGHT-RUST.txt', 'UNLICENSE', 'LICENSE.spdx']) {
      expect(isLicenseFileName(name), name).toBe(true)
    }
    for (const name of ['README.md', 'Cargo.toml', 'package.json', 'license.rs', 'copyright.js', 'notice.d.ts', '.license_template', 'AUTHORS', 'CHANGELOG.md', 'licensing', 'unlicensed.txt']) {
      expect(isLicenseFileName(name), name).toBe(false)
    }
  })

  it('改行と、行の終わりの空白をそろえる（文そのものは、変えない）', () => {
    expect(normalizeText('﻿\r\n  MIT License  \r\n\r\nCopyright (c) A\t\r\n\r\n')).toBe('  MIT License\n\nCopyright (c) A')
    expect(normalizeText('a\rb')).toBe('a\nb')
    expect(decodeText(Buffer.from('© 2020 A', 'utf8'))).toBe('© 2020 A')
    expect(decodeText(Buffer.from('© 2020 A', 'latin1'))).toBe('© 2020 A')
  })

  // フォルダーの代わりに、決まった文書を返す（ファイルを読まずに確かめる）
  const files = {
    a: [{ file: 'LICENSE', text: 'MIT\nCopyright A' }],
    b: [
      { file: 'LICENSE-APACHE', text: 'Apache' },
      { file: 'LICENSE-MIT', text: 'MIT\nCopyright A' },
    ],
    c: [],
    d: [{ file: 'license-apache', text: 'Apache' }],
  }
  const packages = ['a', 'b', 'c', 'd'].map((name) => ({ name, version: '1.0.0', license: 'MIT', dir: name }))
  const collected = collectNotices(packages, (dir) => files[dir])

  it('同じ文書は、1つにまとめる。文書が無い部品は、別に並べる', () => {
    expect(collected.groups).toEqual([
      {
        text: 'MIT\nCopyright A',
        uses: [
          { name: 'a', version: '1.0.0', file: 'LICENSE' },
          { name: 'b', version: '1.0.0', file: 'LICENSE-MIT' },
        ],
      },
      {
        text: 'Apache',
        uses: [
          { name: 'b', version: '1.0.0', file: 'LICENSE-APACHE' },
          { name: 'd', version: '1.0.0', file: 'license-apache' },
        ],
      },
    ])
    expect(collected.none).toEqual([{ name: 'c', version: '1.0.0', license: 'MIT' }])
  })

  it('部品が自分で指したファイル（license-file）も読む', () => {
    const seen = []
    collectNotices([{ name: 'x', version: '1.0.0', license: '不明', dir: 'x', licenseFile: 'docs/terms.txt' }], (dir, extra) => (seen.push([dir, extra]), []))
    expect(seen).toEqual([['x', ['docs/terms.txt']]])
  })

  it('ファイルの中身は、4つのかたまりに分けられて、組み立て直すと元に戻る', () => {
    const npm = renderSide(NPM_LABEL, collected)
    const rust = renderSide(RUST_LABEL, { groups: [], none: [] })
    const text = joinNotices(npm, rust)
    expect(splitNotices(text)).toEqual({ npm, rust, data: '' })
    expect(npm.none).toContain('：1件')
    expect(npm.none).toContain('  c 1.0.0（MIT）')
    expect(npm.texts).toContain('：部品 3件、文書 2種類')
    expect(npm.texts.match(/^MIT$/gm)).toHaveLength(1)
    expect(rust.none).toContain('（ありません）')
    // 文書が無い部品の一覧が、全文より先にある
    expect(text.indexOf(rust.none)).toBeLessThan(text.indexOf(npm.texts))
    expect(splitNotices('ちがう形のファイル')).toBeNull()
  })

  it('cargo が無くて、前に作ったものも無いときは、「まだ」と書く', () => {
    const pending = pendingSide(RUST_LABEL)
    expect(isPending(pending)).toBe(true)
    expect(isPending(renderSide(RUST_LABEL, collected))).toBe(false)
    expect(splitNotices(joinNotices(renderSide(NPM_LABEL, collected), pending)).rust).toEqual(pending)
  })
})

describe('ライセンスの全文（THIRD-PARTY-NOTICES.txt）', () => {
  const data = JSON.parse(read('src/licenses.json'))
  const text = read('THIRD-PARTY-NOTICES.txt')
  const parts = splitNotices(text)

  it('決まった形で作ってある', () => {
    expect(parts).not.toBeNull()
    expect(joinNotices(parts.npm, parts.rust, parts.data)).toBe(text)
  })

  it('アプリに入れているデータ（models.dev の一覧）の、著作権の表示とライセンスの文が入っている', () => {
    expect(parts.data).toBe(renderData(dataNotices()))
    expect(parts.data).toContain('Copyright (c) 2025 models.dev')
    expect(parts.data).toContain('MIT License')
  })

  it('画面側は、node_modules の文書と合っている（古いままなら、npm run licenses を動かす）', () => {
    expect(parts.npm).toEqual(renderSide(NPM_LABEL, npmNotices(JSON.parse(read('package-lock.json')))))
  })

  it('MIT と Apache のライセンスの全文が、入っている', () => {
    for (const side of [parts.npm, parts.rust]) {
      expect(side.texts).toContain('Permission is hereby granted, free of charge')
      expect(side.texts).toMatch(/Apache License\s+Version 2\.0, January 2004/)
      expect(side.texts).toMatch(/Copyright \(c\) /)
    }
  })

  it('一覧のどの部品も、全文があるか、「文書が入っていない部品」に並んでいる', () => {
    expect(isPending(parts.rust)).toBe(false)
    for (const [side, rows] of [
      [parts.npm, data.npm],
      [parts.rust, data.rust],
    ]) {
      const missing = rows.filter((p) => mentions(side.texts, p.name, p.version) === mentions(side.none, p.name, p.version))
      expect(missing).toEqual([])
    }
  })

  it('文書が入っていない部品には、申告されているライセンスの種類だけを書く', () => {
    const none = [...parts.rust.none.matchAll(/^  (\S+) (\S+)（(.+)）$/gm)].map(([, name, version, license]) => ({ name, version, license }))
    expect(parts.rust.none).toContain(`：${none.length}件`)
    for (const p of none) expect(data.rust).toContainEqual(p)
    expect(parts.npm.none).toContain('：0件')
  })
})
