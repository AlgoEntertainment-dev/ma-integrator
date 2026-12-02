import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CARGO_FILES, checkVersions, pinnedInternalCrates, readVersions } from './lib/versions.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

describe('リリースの前の、版の番号の確かめ', () => {
  it('いまのリポジトリは、版の番号が、全部の場所でそろっている', () => {
    const versions = readVersions(root)
    expect(Object.keys(versions)).toHaveLength(5)
    expect(checkVersions(versions)).toEqual([])
  })

  it('Rust の部品どうしの参照に、版の番号を書いていない（書くと、版を上げたときに、組み合わなくなる）', () => {
    expect(pinnedInternalCrates(root, CARGO_FILES)).toEqual([])
  })

  it('1か所でも違えば、どこが違うかを返す', () => {
    const versions = { 'package.json': '0.3.0', 'package-lock.json': '0.3.0', 'src-tauri/tauri.conf.json': '0.2.0', 'mobile/src-tauri/tauri.conf.json': '0.3.0', 'Cargo.toml': undefined }
    const problems = checkVersions(versions)
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('src-tauri/tauri.conf.json')
    expect(problems[1]).toContain('Cargo.toml')
  })

  it('タグは、版の番号と同じでなければならない。タグでないとき（手で動かしたとき）は、見ない', () => {
    const same = { 'package.json': '0.3.0', 'package-lock.json': '0.3.0', 'src-tauri/tauri.conf.json': '0.3.0', 'mobile/src-tauri/tauri.conf.json': '0.3.0', 'Cargo.toml': '0.3.0' }
    expect(checkVersions(same, 'v0.3.0')).toEqual([])
    expect(checkVersions(same, undefined)).toEqual([])
    expect(checkVersions(same, 'main')).toEqual([])
    expect(checkVersions(same, 'v0.3.1')[0]).toContain('タグ（v0.3.1）')
    expect(checkVersions({ ...same, 'package.json': '0.3' })[0]).toContain('決まった形')
  })
})
