// 配るファイルの決まり。どのファイルを配るか、どの環境の自動更新に使うか、更新のお知らせファイル（latest.json）の形。
// ファイルにもネットワークにも触らない（テストで確かめやすくするため）。
// 使うのは release-artifacts.mjs（CI）、release-sign.mjs（手元の署名と、公開前の検査）、release-manifest.mjs（CI を使わないとき）。
//
// 環境の名前（latest.json の platforms のキー）は、Tauri の更新の仕組みが決めたもの：
//   windows-x86_64 ／ darwin-aarch64（Apple シリコンの Mac）／ darwin-x86_64（Intel の Mac）など

/** OS ごとの一覧（manifest-<OS>.json）の名前に使う OS。お知らせファイルには、この順に並ぶ */
export const RELEASE_OS = ['windows', 'macos', 'linux']

/** ビルドの出力（bundle）の中で、見にいくフォルダ */
export const BUNDLE_FOLDERS = ['nsis', 'msi', 'dmg', 'macos', 'appimage']

/** 一覧の OS の名前 → 環境の名前の先頭 */
const PLATFORM_PREFIX = { windows: 'windows', macos: 'darwin', linux: 'linux' }
const PLATFORM = /^(windows|darwin|linux)-(x86_64|aarch64|i686|armv7)$/

/**
 * macOS のアプリが、どの種類の Mac 向けか。
 * triple は、ビルドのときに指定した種類（target/<triple>/release の <triple>）。指定なしなら、ビルドした Mac と同じ種類。
 * universal は、Apple シリコンと Intel の両方で動く1つのアプリ。
 */
export function macArch(triple = '', hostArch = process.arch) {
  if (triple.startsWith('universal')) return 'universal'
  if (triple.startsWith('aarch64')) return 'aarch64'
  if (triple.startsWith('x86_64')) return 'x64'
  return hostArch === 'arm64' ? 'aarch64' : 'x64'
}

/** macOS の更新ファイルを使う環境。universal なら、1つのファイルを、両方の種類の Mac に届ける */
export function macPlatforms(triple = '', hostArch = process.arch) {
  const arch = macArch(triple, hostArch)
  if (arch === 'universal') return ['darwin-aarch64', 'darwin-x86_64']
  return [arch === 'aarch64' ? 'darwin-aarch64' : 'darwin-x86_64']
}

/**
 * 0.6.20：配布元に置くときの名前。ビルドの出力は、人に見える名前（例：「MA Integration_0.8.0_x64-setup.exe」）で出るので、
 * 空白を抜いて、英数字の名前（app.config.json の productName。例：「MAIntegration_0.8.0_x64-setup.exe」）にそろえる
 */
export const publishedName = (file) => file.replace(/\s+/g, '')

/**
 * bundle のフォルダにあるファイルが、配るものかを決める。配らないものは undefined。
 *   name      … 配布元に置くときの名前
 *   platforms … そのファイルを自動更新に使う環境。空なら、手で入れる人向けの配布物（.msi や .dmg）
 *   pack      … true なら、そのまま置かずに、tar.gz にまとめてから置く（macOS のアプリ）
 */
export function releaseFile({ folder, file, version, productName, triple = '', hostArch = process.arch }) {
  // 版の番号が入るファイル名は、いまの版のものだけを使う（前の版の残りを拾わない）
  const current = file.includes(`_${version}_`)
  switch (folder) {
    // Windows：NSIS のインストーラーが、そのまま自動更新のファイルになる
    case 'nsis':
      return file.endsWith('-setup.exe') && current ? { name: publishedName(file), platforms: [file.includes('arm64') ? 'windows-aarch64' : 'windows-x86_64'], pack: false } : undefined
    case 'msi':
      return file.endsWith('.msi') && current ? { name: publishedName(file), platforms: [], pack: false } : undefined
    // macOS：.dmg は手で入れる人向け。自動更新には、アプリ（.app）を tar.gz にまとめたものを使う
    case 'dmg':
      return file.endsWith('.dmg') && current ? { name: publishedName(file), platforms: [], pack: false } : undefined
    case 'macos':
      if (!file.endsWith('.app')) return undefined
      return {
        name: `${productName ?? file.slice(0, -'.app'.length)}_${version}_${macArch(triple, hostArch)}.app.tar.gz`,
        platforms: macPlatforms(triple, hostArch),
        pack: true,
      }
    // Linux：AppImage が、そのまま自動更新のファイルになる
    case 'appimage':
      return file.endsWith('.AppImage') ? { name: publishedName(file), platforms: [file.includes('aarch64') ? 'linux-aarch64' : 'linux-x86_64'], pack: false } : undefined
    default:
      return undefined
  }
}

/**
 * ビルドの出力の一覧から、配るファイルを決める。
 *   bundles … [{ triple, folders: { nsis: [ファイル名…], dmg: […], macos: […] } }]
 * 返すのは [{ triple, folder, file, name, platforms, pack }]。同じ名前になるものは、先に見つけたほうだけ。
 */
export function planRelease({ bundles, version, productName, hostArch = process.arch }) {
  const plan = []
  for (const { triple = '', folders = {} } of bundles) {
    for (const folder of BUNDLE_FOLDERS) {
      for (const file of folders[folder] ?? []) {
        const found = releaseFile({ folder, file, version, productName, triple, hostArch })
        if (found && !plan.some((p) => p.name === found.name)) plan.push({ triple, folder, file, ...found })
      }
    }
  }
  return plan
}

/** そろえたファイルが、その OS の配布物として足りているか。問題の一覧を返す（無ければ空） */
export function releaseProblems(os, files, version) {
  const problems = []
  if (!files.some((f) => f.platforms.length > 0)) problems.push(`版 ${version} の、自動更新に使えるファイルが見つかりません。先に npm run app:build を実行してください。`)
  if (os === 'macos' && !files.some((f) => f.file.endsWith('.dmg'))) problems.push(`版 ${version} の .dmg（手で入れる人向けのインストーラー）が見つかりません。`)
  // 1つの環境に届けるファイルは、1つだけ（2つあると、どちらを届けるのかが決まらない）
  for (const platform of new Set(files.flatMap((f) => f.platforms))) {
    const same = files.filter((f) => f.platforms.includes(platform))
    if (same.length > 1) problems.push(`${platform} 向けの更新ファイルが、2つ以上あります（${same.map((f) => f.file).join('、')}）。前のビルドの残りを消してから、やり直してください。`)
  }
  return problems
}

/**
 * macOS の更新ファイル（tar.gz）の中身の一覧が、更新の仕組みが受け付ける形かを確かめる。問題の一覧を返す。
 *   entries … tar -tzf が出した行 ／ appDir … 中に入っているはずのアプリのフォルダ名（例：MultiAIChat.app）
 * 更新の仕組みは、いちばん上のフォルダ（.app）を1つ外して、中身を入れ替える。だから、.app の外にファイルがあると、入れ替えに失敗する。
 * 「._」で始まるファイル（macOS の tar が、追加の情報を入れるために作ることがある）は、アプリの署名を壊す。
 */
export function archiveProblems(entries, appDir) {
  const paths = entries.map((entry) => entry.trim().replace(/^\.\//, '')).filter(Boolean)
  const problems = []
  if (paths.length === 0) problems.push('中身が空です。')
  const outside = paths.filter((path) => path !== appDir && !path.startsWith(`${appDir}/`))
  if (outside.length) problems.push(`${appDir} の外に、ファイルが入っています：${outside.slice(0, 3).join('、')}`)
  const extra = paths.filter((path) => path.split('/').some((part) => part.startsWith('._')))
  if (extra.length) problems.push(`「._」で始まるファイルが入っています（アプリの署名が壊れます）：${extra.slice(0, 3).join('、')}`)
  if (paths.length && !paths.includes(`${appDir}/Contents/Info.plist`)) problems.push(`${appDir}/Contents/Info.plist がありません（アプリの形になっていません）。`)
  return problems
}

/**
 * CI が置いた一覧（manifest-<OS>.json）から、署名するファイル（自動更新に使うファイル）を取り出す。
 * 形がおかしいときは、署名を始める前に、理由を付けて投げる。
 * 返すのは [{ os, file, sha256, platforms }]。一覧が1つ（Windows だけ）でも、そのまま通る。
 */
export function updaterFiles(manifests, version) {
  const items = []
  const owner = new Map()
  for (const manifest of manifests) {
    const os = manifest?.os
    if (!RELEASE_OS.includes(os)) throw new Error(`配布元の一覧の OS が、分かりません：${os}`)
    if (manifest.version !== version) throw new Error(`配布元の一覧（${os}）の版が違います：${manifest.version}`)
    if (!Array.isArray(manifest.files)) throw new Error(`配布元の一覧（${os}）に、ファイルの一覧がありません。`)
    for (const item of manifest.files) {
      if (!Array.isArray(item?.platforms) || item.platforms.length === 0) continue
      // ファイル名は、フォルダを含まない名前だけ（手元の作業用フォルダの外に、書かせない）
      if (typeof item.file !== 'string' || !/^[^/\\]+$/.test(item.file) || item.file === '.' || item.file === '..') {
        throw new Error(`配布元の一覧（${os}）のファイル名が、おかしな形です：${item.file}`)
      }
      if (typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) throw new Error(`配布元の一覧（${os}）の ${item.file} に、確かめるための値（sha256）がありません。`)
      for (const platform of item.platforms) {
        // Windows の一覧が Mac 向けを名乗る、といった取り違えを通さない
        if (!PLATFORM.test(platform) || !platform.startsWith(`${PLATFORM_PREFIX[os]}-`)) throw new Error(`配布元の一覧（${os}）の ${item.file} の届け先が、おかしな形です：${platform}`)
        if (owner.has(platform)) throw new Error(`${platform} 向けの更新ファイルが、2つあります：${owner.get(platform)}、${item.file}`)
        owner.set(platform, item.file)
      }
      items.push({ os, file: item.file, sha256: item.sha256, platforms: [...item.platforms] })
    }
  }
  return items
}

/**
 * 更新のお知らせファイル（latest.json）を組み立てる。
 *   signed … [{ platforms, signature, url }]。universal の Mac 版は、2つの環境（darwin-aarch64・darwin-x86_64）が、同じファイルを指す
 */
export function buildLatest({ version, notes = '', pubDate = new Date().toISOString(), signed }) {
  const platforms = {}
  for (const { platforms: names, signature, url } of signed) {
    for (const name of names) platforms[name] = { signature, url }
  }
  return { version, notes, pub_date: pubDate, platforms }
}

/** 前のお知らせファイルでは届けていたのに、今回は入っていない環境 */
export function droppedPlatforms(previous, platformNames) {
  return Object.keys(previous?.platforms ?? {}).filter((name) => !platformNames.includes(name))
}

/**
 * お知らせファイルが、公開してよい形かを確かめる（ネットワークを使わない部分）。問題の一覧を返す（無ければ空）。
 *   base … 配布元の app/ の URL。更新ファイルは、この配布元の、その版の場所（<base>/<版>/）にあるものだけ
 * Windows だけ（Mac のジョブを飛ばした版）でも、通る。
 */
export function latestProblems(latest, base) {
  if (!/^\d+\.\d+\.\d+$/.test(latest?.version ?? '')) return ['release/latest.json の version が、版の番号の形ではありません。']
  const platforms = Object.entries(latest.platforms ?? {})
  if (platforms.length === 0) return ['release/latest.json に、対象の環境が1つもありません。']
  const problems = []
  for (const [platform, entry] of platforms) {
    if (!PLATFORM.test(platform)) problems.push(`${platform} は、知らない環境の名前です。`)
    if (typeof entry?.signature !== 'string' || entry.signature.length < 40) problems.push(`${platform} の署名がありません。`)
    if (typeof entry?.url !== 'string' || !entry.url.startsWith(`${base}/${latest.version}/`)) {
      problems.push(`${platform} の URL が、配布元（${base}/${latest.version}/）のものではありません：${entry?.url}`)
    } else if (platform.startsWith('darwin-') && !entry.url.endsWith('.app.tar.gz')) {
      // Mac の更新の仕組みは、アプリを tar.gz にまとめたものしか入れられない（.dmg は入れられない）
      problems.push(`${platform} の更新ファイルが、.app.tar.gz ではありません：${entry.url}`)
    }
  }
  return problems
}
