// 配布元の設定（dist:configure）と、更新ファイルへの署名の部品のテスト。
// 本物の設定・鍵には触らない：一時フォルダに、設定ファイルの写しと、テスト用の鍵を作って確かめる。
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createUpdaterKey, ROOT, signUpdateFile } from './lib/keys.mjs'
import { archiveProblems, buildLatest, droppedPlatforms, latestProblems, macPlatforms, planRelease, releaseProblems, updaterFiles } from './lib/release-files.mjs'

let dir
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'multiaichat-release-test-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('npm run dist:configure（配布元のドメインを、設定に書く）', () => {
  function copy() {
    mkdirSync(join(dir, 'src-tauri'), { recursive: true })
    cpSync(join(ROOT, 'src-tauri', 'tauri.conf.json'), join(dir, 'src-tauri', 'tauri.conf.json'))
  }
  const run = (...args) => spawnSync(process.execPath, [join(ROOT, 'scripts', 'dist-configure.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, CATALOG_AUTOMATION_ROOT: dir } })
  const read = (...path) => JSON.parse(readFileSync(join(dir, ...path), 'utf8'))

  it('更新のお知らせファイルの URL を、そのドメインに向ける（カタログの URL は、もう書かない）', () => {
    copy()
    const before = read('src-tauri', 'tauri.conf.json')
    const result = run('https://D1234abcd.cloudfront.net/')
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const conf = read('src-tauri', 'tauri.conf.json')
    expect(conf.plugins.updater.endpoints).toEqual(['https://d1234abcd.cloudfront.net/app/latest.json'])
    // 公開鍵や、ほかの設定は変えない
    expect(conf.plugins.updater.pubkey).toBe(before.plugins.updater.pubkey)
    expect({ ...conf, plugins: before.plugins }).toEqual(before)
    expect(result.stdout).not.toContain('catalog')
  })

  it('ドメインの形でないもの・仮の値は、受け付けない（何も書き換えない）', () => {
    copy()
    const before = readFileSync(join(dir, 'src-tauri', 'tauri.conf.json'), 'utf8')
    for (const bad of ['', 'not a domain', 'example.invalid', 'd123.cloudfront.net/path', 'http://']) {
      expect(run(bad).status, bad).toBe(2)
    }
    expect(readFileSync(join(dir, 'src-tauri', 'tauri.conf.json'), 'utf8')).toBe(before)
  })
})

describe('同梱の設定（アプリ本体の更新）', () => {
  it('署名に結び付いた版の番号と、お知らせファイルの版の番号が合わない更新は、受け付けない設定にしてある', () => {
    const conf = JSON.parse(readFileSync(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'))
    expect(conf.plugins.updater.requireSignedVersion).toBe(true)
    // CI では、更新ファイルへの署名をしない（鍵を置かない）ための設定
    expect(JSON.parse(readFileSync(join(ROOT, 'src-tauri', 'tauri.ci.conf.json'), 'utf8'))).toEqual({ bundle: { createUpdaterArtifacts: false } })
  })
})

describe('更新ファイルへの署名（手元の鍵で行う）', () => {
  it('署名には、版の番号が結び付く。パスワードが違えば、署名できない', () => {
    const key = join(dir, 'updater.key')
    createUpdaterKey(key, 'テスト用のパスワード')
    const file = join(dir, 'MultiAIChat_0.3.0_x64-setup.exe')
    writeFileSync(file, 'installer bytes')
    const env = (password) => ({ ...process.env, TAURI_SIGNING_PRIVATE_KEY: readFileSync(key, 'utf8').trim(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password })

    const signature = signUpdateFile(file, env('テスト用のパスワード'), '0.3.0')
    const decoded = Buffer.from(signature, 'base64').toString('utf8')
    expect(decoded).toContain('trusted comment')
    expect(decoded).toContain('MultiAIChat_0.3.0_x64-setup.exe')
    expect(decoded).toContain('0.3.0')
    expect(decoded).not.toContain('テスト用のパスワード')

    rmSync(`${file}.sig`)
    expect(() => signUpdateFile(file, env('ちがう'), '0.3.0')).toThrow('署名できませんでした')
  }, 120_000)
})

// ---- ここから下は、ファイルにもネットワークにも触らない（決まりだけを確かめる） ----

const VERSION = '0.3.0'
const BASE = 'https://d1234abcd.cloudfront.net/app'
const sha = (letter) => letter.repeat(64)
/** ビルドの出力の一覧（Windows の CI） */
const windowsBundles = [
  {
    triple: '',
    folders: {
      nsis: ['MultiAIChat_0.3.0_x64-setup.exe', 'MultiAIChat_0.3.0_x64-setup.exe.sig', 'MultiAIChat_0.2.0_x64-setup.exe'],
      msi: ['MultiAIChat_0.3.0_x64_ja-JP.msi', 'MultiAIChat_0.2.0_x64_ja-JP.msi'],
    },
  },
]
/** ビルドの出力の一覧（macOS の CI。--target universal-apple-darwin） */
const macBundles = [
  {
    triple: 'universal-apple-darwin',
    folders: {
      dmg: ['MultiAIChat_0.3.0_universal.dmg', 'MultiAIChat_0.2.0_universal.dmg'],
      // 手元のビルドでは、Tauri が作った .app.tar.gz と .sig も並ぶ。CI では使わない（自分でまとめ直す）
      macos: ['MultiAIChat.app', 'MultiAIChat.app.tar.gz', 'MultiAIChat.app.tar.gz.sig'],
    },
  },
]
const plan = (bundles, hostArch = 'x64') => planRelease({ bundles, version: VERSION, productName: 'MultiAIChat', hostArch })
/** CI が配布元に置く一覧（manifest-<OS>.json）の形にする */
const manifestOf = (os, bundles, letter) => ({ version: VERSION, os, files: plan(bundles).map((p) => ({ file: p.name, sha256: sha(letter), size: 1, platforms: p.platforms })) })
/** 手元の署名のかわり（どのファイルの署名かが分かる文字列） */
const sign = (items) => items.map((item) => ({ platforms: item.platforms, signature: `署名：${item.file}`.padEnd(60, '＝'), url: `${BASE}/${VERSION}/${encodeURIComponent(item.file)}` }))

describe('配るファイルの決まり（CI がそろえるもの）', () => {
  it('Windows：-setup.exe を自動更新に使い、.msi は手で入れる人向け。前の版の残りと .sig は拾わない', () => {
    expect(plan(windowsBundles).map(({ name, platforms, pack }) => ({ name, platforms, pack }))).toEqual([
      { name: 'MultiAIChat_0.3.0_x64-setup.exe', platforms: ['windows-x86_64'], pack: false },
      { name: 'MultiAIChat_0.3.0_x64_ja-JP.msi', platforms: [], pack: false },
    ])
    expect(releaseProblems('windows', manifestOf('windows', windowsBundles, 'a').files, VERSION)).toEqual([])
  })

  it('0.6.20：人に見える名前（空白あり）で出たファイルは、英数字の名前で配る', () => {
    const named = [{ triple: '', folders: { nsis: ['MA Integration_0.3.0_x64-setup.exe'], dmg: ['MA Integration_0.3.0_universal.dmg'], macos: ['MA Integration.app'] } }]
    const found = planRelease({ bundles: named, version: VERSION, productName: 'MAIntegration', hostArch: 'arm64' })
    expect(found.map(({ file, name }) => ({ file, name }))).toEqual([
      { file: 'MA Integration_0.3.0_x64-setup.exe', name: 'MAIntegration_0.3.0_x64-setup.exe' },
      { file: 'MA Integration_0.3.0_universal.dmg', name: 'MAIntegration_0.3.0_universal.dmg' },
      { file: 'MA Integration.app', name: 'MAIntegration_0.3.0_aarch64.app.tar.gz' },
    ])
  })

  it('macOS（universal）：.dmg は手で入れる人向け。アプリは tar.gz にまとめて、Apple シリコンと Intel の両方に届ける', () => {
    expect(plan(macBundles).map(({ folder, file, name, platforms, pack }) => ({ folder, file, name, platforms, pack }))).toEqual([
      { folder: 'dmg', file: 'MultiAIChat_0.3.0_universal.dmg', name: 'MultiAIChat_0.3.0_universal.dmg', platforms: [], pack: false },
      { folder: 'macos', file: 'MultiAIChat.app', name: 'MultiAIChat_0.3.0_universal.app.tar.gz', platforms: ['darwin-aarch64', 'darwin-x86_64'], pack: true },
    ])
    expect(releaseProblems('macos', manifestOf('macos', macBundles, 'b').files, VERSION)).toEqual([])
  })

  it('macOS（種類ごとのビルド）：その種類の Mac にだけ届ける。種類の指定なしなら、ビルドした Mac と同じ種類', () => {
    const app = (triple) => [{ triple, folders: { macos: ['MultiAIChat.app'] } }]
    expect(plan(app('aarch64-apple-darwin')).map((p) => [p.name, p.platforms])).toEqual([['MultiAIChat_0.3.0_aarch64.app.tar.gz', ['darwin-aarch64']]])
    expect(plan(app('x86_64-apple-darwin')).map((p) => [p.name, p.platforms])).toEqual([['MultiAIChat_0.3.0_x64.app.tar.gz', ['darwin-x86_64']]])
    expect(plan(app(''), 'arm64').map((p) => p.platforms)).toEqual([['darwin-aarch64']])
    expect(plan(app(''), 'x64').map((p) => p.platforms)).toEqual([['darwin-x86_64']])
    expect(macPlatforms('universal-apple-darwin')).toEqual(['darwin-aarch64', 'darwin-x86_64'])
  })

  it('足りない・重なっているときは、配布元に置く前に止める', () => {
    // 自動更新に使えるファイルが無い
    expect(releaseProblems('windows', [{ file: 'MultiAIChat_0.3.0_x64_ja-JP.msi', platforms: [] }], VERSION)).toHaveLength(1)
    // macOS なのに、.dmg が無い
    const noDmg = plan([{ triple: 'universal-apple-darwin', folders: { macos: ['MultiAIChat.app'] } }]).map((p) => ({ file: p.name, platforms: p.platforms }))
    expect(releaseProblems('macos', noDmg, VERSION).join('\n')).toContain('.dmg')
    // 前のビルドの残りがあって、同じ Mac 向けの更新ファイルが2つになる
    const twice = plan([...macBundles, { triple: 'aarch64-apple-darwin', folders: { macos: ['MultiAIChat.app'] } }]).map((p) => ({ file: p.name, platforms: p.platforms }))
    expect(releaseProblems('macos', twice, VERSION).join('\n')).toContain('darwin-aarch64 向けの更新ファイルが、2つ以上あります')
  })

  it('macOS の更新ファイル（tar.gz）は、いちばん上が .app の1つだけで、「._」のファイルを含まない形だけを通す', () => {
    const good = ['MultiAIChat.app/', 'MultiAIChat.app/Contents/', 'MultiAIChat.app/Contents/Info.plist', 'MultiAIChat.app/Contents/MacOS/MultiAIChat', 'MultiAIChat.app/Contents/_CodeSignature/CodeResources', '']
    expect(archiveProblems(good, 'MultiAIChat.app')).toEqual([])
    expect(archiveProblems(good.map((entry) => (entry ? `./${entry}` : entry)), 'MultiAIChat.app')).toEqual([])
    expect(archiveProblems([...good, '._MultiAIChat.app'], 'MultiAIChat.app').join('\n')).toContain('._MultiAIChat.app')
    expect(archiveProblems([...good, 'MultiAIChat.app/Contents/MacOS/._MultiAIChat'], 'MultiAIChat.app').join('\n')).toContain('「._」で始まるファイル')
    expect(archiveProblems(['MultiAIChat.app/', 'MultiAIChat.app/Contents/MacOS/MultiAIChat'], 'MultiAIChat.app').join('\n')).toContain('Info.plist')
    expect(archiveProblems([], 'MultiAIChat.app')).not.toEqual([])
  })
})

describe('更新のお知らせファイル（latest.json）の組み立てと検査', () => {
  it('Windows と macOS の両方があれば、windows-x86_64・darwin-aarch64・darwin-x86_64 の3つが入る。Mac の2つは、同じファイルと同じ署名を指す', () => {
    const items = updaterFiles([manifestOf('windows', windowsBundles, 'a'), manifestOf('macos', macBundles, 'b')], VERSION)
    // 署名するのは、自動更新に使うファイルだけ（.msi と .dmg には署名しない）。universal の Mac 版は、1回だけ
    expect(items).toEqual([
      { os: 'windows', file: 'MultiAIChat_0.3.0_x64-setup.exe', sha256: sha('a'), platforms: ['windows-x86_64'] },
      { os: 'macos', file: 'MultiAIChat_0.3.0_universal.app.tar.gz', sha256: sha('b'), platforms: ['darwin-aarch64', 'darwin-x86_64'] },
    ])
    const latest = buildLatest({ version: VERSION, notes: '直しました', pubDate: '2026-11-17T00:00:00.000Z', signed: sign(items) })
    expect(latest).toMatchObject({ version: VERSION, notes: '直しました', pub_date: '2026-11-17T00:00:00.000Z' })
    expect(Object.keys(latest.platforms)).toEqual(['windows-x86_64', 'darwin-aarch64', 'darwin-x86_64'])
    expect(latest.platforms['windows-x86_64'].url).toBe(`${BASE}/0.3.0/MultiAIChat_0.3.0_x64-setup.exe`)
    expect(latest.platforms['darwin-aarch64'].url).toBe(`${BASE}/0.3.0/MultiAIChat_0.3.0_universal.app.tar.gz`)
    expect(latest.platforms['darwin-x86_64']).toEqual(latest.platforms['darwin-aarch64'])
    expect(latest.platforms['darwin-aarch64'].signature).toContain('MultiAIChat_0.3.0_universal.app.tar.gz')
    expect(latestProblems(latest, BASE)).toEqual([])
  })

  it('Windows だけ（Mac のジョブを飛ばした版）でも、公開できる形のお知らせファイルになる', () => {
    const items = updaterFiles([manifestOf('windows', windowsBundles, 'a')], VERSION)
    const latest = buildLatest({ version: VERSION, signed: sign(items) })
    expect(Object.keys(latest.platforms)).toEqual(['windows-x86_64'])
    expect(latest.notes).toBe('')
    expect(Number.isNaN(Date.parse(latest.pub_date))).toBe(false)
    expect(latestProblems(latest, BASE)).toEqual([])
  })

  it('前の版では届けていた環境が、今回は無いことに気づける（Mac のジョブが終わる前に署名した、など）', () => {
    const both = buildLatest({ version: '0.2.0', signed: sign(updaterFiles([{ ...manifestOf('windows', windowsBundles, 'a'), version: '0.2.0' }, { ...manifestOf('macos', macBundles, 'b'), version: '0.2.0' }], '0.2.0')) })
    const windowsOnly = updaterFiles([manifestOf('windows', windowsBundles, 'a')], VERSION).flatMap((item) => item.platforms)
    expect(droppedPlatforms(both, windowsOnly)).toEqual(['darwin-aarch64', 'darwin-x86_64'])
    expect(droppedPlatforms(both, ['windows-x86_64', 'darwin-aarch64', 'darwin-x86_64'])).toEqual([])
    // はじめて出す版（前のお知らせファイルが無い）と、前から Windows だけの版は、何も減っていない
    expect(droppedPlatforms(undefined, windowsOnly)).toEqual([])
    expect(droppedPlatforms(buildLatest({ version: '0.2.0', signed: sign(updaterFiles([{ ...manifestOf('windows', windowsBundles, 'a'), version: '0.2.0' }], '0.2.0')) }), windowsOnly)).toEqual([])
  })

  it('配布元の一覧の形がおかしいときは、署名を始める前に止める', () => {
    const windows = manifestOf('windows', windowsBundles, 'a')
    const mac = manifestOf('macos', macBundles, 'b')
    const withFile = (manifest, change) => ({ ...manifest, files: manifest.files.map((f) => (f.platforms.length ? { ...f, ...change } : f)) })
    // 版が違う
    expect(() => updaterFiles([windows, { ...mac, version: '0.2.9' }], VERSION)).toThrow('版が違います')
    // フォルダを含む名前（手元の作業用フォルダの外に書かせない）
    expect(() => updaterFiles([withFile(windows, { file: '../evil.exe' })], VERSION)).toThrow('ファイル名')
    expect(() => updaterFiles([withFile(windows, { file: 'a\\b.exe' })], VERSION)).toThrow('ファイル名')
    // 確かめるための値が無い
    expect(() => updaterFiles([withFile(mac, { sha256: '' })], VERSION)).toThrow('sha256')
    // macOS の一覧が、Windows 向けを名乗る
    expect(() => updaterFiles([windows, withFile(mac, { platforms: ['windows-x86_64'] })], VERSION)).toThrow('届け先')
    // 同じ環境に届けるファイルが、2つある
    const second = { ...mac, files: [...mac.files, { file: 'MultiAIChat_0.3.0_aarch64.app.tar.gz', sha256: sha('c'), size: 1, platforms: ['darwin-aarch64'] }] }
    expect(() => updaterFiles([second], VERSION)).toThrow('darwin-aarch64 向けの更新ファイルが、2つあります')
    expect(() => updaterFiles([{ ...windows, os: 'beos' }], VERSION)).toThrow('OS')
  })

  it('公開前の検査：署名が無い・配布元の外のURL・Mac 向けが .app.tar.gz でない、は通さない', () => {
    const latest = buildLatest({ version: VERSION, signed: sign(updaterFiles([manifestOf('windows', windowsBundles, 'a'), manifestOf('macos', macBundles, 'b')], VERSION)) })
    const change = (platform, entry) => ({ ...latest, platforms: { ...latest.platforms, [platform]: { ...latest.platforms[platform], ...entry } } })
    expect(latestProblems(change('darwin-x86_64', { signature: '' }), BASE)).toEqual(['darwin-x86_64 の署名がありません。'])
    expect(latestProblems(change('darwin-aarch64', { url: 'https://evil.example/app/0.3.0/MultiAIChat_0.3.0_universal.app.tar.gz' }), BASE).join('\n')).toContain('配布元')
    // 前の版の場所を指している
    expect(latestProblems(change('windows-x86_64', { url: `${BASE}/0.2.0/MultiAIChat_0.2.0_x64-setup.exe` }), BASE).join('\n')).toContain('配布元')
    // .dmg は、自動更新では入れられない
    expect(latestProblems(change('darwin-aarch64', { url: `${BASE}/0.3.0/MultiAIChat_0.3.0_universal.dmg` }), BASE).join('\n')).toContain('.app.tar.gz ではありません')
    expect(latestProblems({ ...latest, platforms: { ...latest.platforms, 'macos-arm64': latest.platforms['darwin-aarch64'] } }, BASE).join('\n')).toContain('知らない環境の名前')
    expect(latestProblems({ ...latest, platforms: {} }, BASE)).toHaveLength(1)
    expect(latestProblems({ ...latest, version: 'v0.3.0' }, BASE)).toHaveLength(1)
  })
})

// 公開のリポジトリの写しには、リリースのワークフローを入れない（scripts/public-snapshot.mjs）
const RELEASE_WORKFLOW = join(ROOT, '.github', 'workflows', 'release.yml')
describe.skipIf(!existsSync(RELEASE_WORKFLOW))('macOS 版の署名の設定（ワークフローと、手順書）', () => {
  // 飛ばすときも、この中は読まれる。ファイルが無いときは、読まない
  const workflow = existsSync(RELEASE_WORKFLOW) ? readFileSync(RELEASE_WORKFLOW, 'utf8') : ''
  const guide = readFileSync(join(ROOT, 'docs', 'setup', 'mac-signing.md'), 'utf8')
  const SECRETS = ['APPLE_API_ISSUER', 'APPLE_API_KEY', 'APPLE_API_KEY_P8', 'APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD', 'APPLE_SIGNING_IDENTITY']

  it('ワークフローが使う Apple の Secrets は6つで、手順書にも、同じ名前で書いてある', () => {
    const used = [...new Set([...workflow.matchAll(/secrets\.(APPLE_[A-Z0-9_]+)/g)].map((m) => m[1]))].sort()
    expect(used).toEqual(SECRETS)
    for (const name of SECRETS) expect(guide, name).toContain(`\`${name}\``)
    // 手順書に、ワークフローが使わない名前を書かない（APPLE_API_KEY_PATH は、ワークフローが自分で作る環境変数）
    const written = [...new Set([...guide.matchAll(/APPLE_[A-Z0-9_]+/g)].map((m) => m[0]))].filter((name) => name !== 'APPLE_API_KEY_PATH').sort()
    expect(written).toEqual(SECRETS)
  })

  it('macOS のジョブは、Secrets がそろっているときだけ動く。更新用の鍵は、ワークフローに出てこない', () => {
    expect(workflow).toMatch(/\n {2}macos:\r?\n {4}needs: \[mac-ready, tests\]\r?\n {4}if: needs\.mac-ready\.outputs\.ready == 'true'\r?\n/)
    // インストーラーを作る前に、3つの OS でテストを通す（ふだんの push は Linux だけなので、ここで確かめる）
    expect(workflow).toMatch(/\n {2}tests:\r?\n {4}uses: \.\/\.github\/workflows\/tests\.yml\r?\n {4}with:\r?\n {6}all_os: true\r?\n {6}rust_always: true\r?\n/)
    expect(workflow).toMatch(/\n {2}windows:\r?\n {4}needs: tests\r?\n/)
    // 準備の確認は、6つすべてを見る
    for (const name of SECRETS) expect(workflow).toContain(`HAS_${name}: \${{ secrets.${name} != '' }}`)
    // 署名と公証を確かめる手順がある（署名なしの Mac 版を、気づかずに出さない）
    for (const command of ['codesign --verify', 'xcrun stapler validate', 'spctl -a -vv']) expect(workflow).toContain(command)
    expect(workflow).not.toContain('TAURI_SIGNING_PRIVATE_KEY')
  })
})
