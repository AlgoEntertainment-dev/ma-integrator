// 版の番号が書いてある場所を読んで、そろっているかを確かめる（リリースのワークフローと、手元の確認で使う）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 版の番号が書いてある場所と、そこに書いてある値 */
export function readVersions(root) {
  const json = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'))
  const lock = json('package-lock.json')
  const cargo = readFileSync(join(root, 'Cargo.toml'), 'utf8')
  // [workspace.package] の version（Rust の全体の版）
  const workspace = /\[workspace\.package\][^[]*?^version = "([^"]*)"/ms.exec(cargo)
  return {
    'package.json': json('package.json').version,
    'package-lock.json': lock.packages?.['']?.version ?? lock.version,
    'src-tauri/tauri.conf.json': json(join('src-tauri', 'tauri.conf.json')).version,
    'mobile/src-tauri/tauri.conf.json': json(join('mobile', 'src-tauri', 'tauri.conf.json')).version,
    'Cargo.toml': workspace?.[1],
  }
}

/**
 * 版の番号が、全部の場所で同じか。タグ（v0.3.0 の形）があれば、それとも同じか。
 * 問題があれば、理由の並びを返す（無ければ、空）
 */
export function checkVersions(versions, tag) {
  const problems = []
  const expected = versions['package.json']
  if (!/^\d+\.\d+\.\d+$/.test(expected ?? '')) problems.push(`package.json の版の番号が、決まった形（例：0.3.0）ではありません：${expected}`)
  for (const [place, version] of Object.entries(versions)) {
    if (version !== expected) problems.push(`${place} の版（${version ?? '無い'}）が、package.json の版（${expected}）と違います`)
  }
  if (tag && /^v\d/.test(tag) && tag !== `v${expected}`) problems.push(`タグ（${tag}）が、版の番号（v${expected}）と違います`)
  return problems
}

/** Rust の部品どうしの参照に、版の番号を書いていないこと（書くと、版を上げたときに、組み合わなくなる） */
export function pinnedInternalCrates(root, files) {
  const pinned = []
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8')
    for (const line of text.split('\n')) {
      if (/^maic-[a-z]+\s*=\s*\{[^}]*\bversion\s*=/.test(line) && /\bpath\s*=/.test(line)) pinned.push(`${file}: ${line.trim()}`)
    }
  }
  return pinned
}

export const CARGO_FILES = ['crates/core/Cargo.toml', 'crates/link/Cargo.toml', 'crates/server/Cargo.toml', 'src-tauri/Cargo.toml', 'mobile/src-tauri/Cargo.toml']
