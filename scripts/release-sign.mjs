// アプリ本体の更新を公開するための、あなたの承認（署名）。手元の PC で実行する。
//   npm run release:sign                       … いまの版（tauri.conf.json の version）に署名して、release/latest.json を作る
//   npm run release:sign -- --notes notes.md   … 利用者に見せる更新内容を付ける
//   npm run release:sign -- --version 0.3.0    … 版を指定する
//   npm run release:sign -- --allow-missing    … 前の版では届けていた環境（例：macOS）が、今回は無くても、そのまま出す
//   node scripts/release-sign.mjs check        … release/latest.json が、公開してよい形かを確かめる（CI が使う）
//
// 流れ：
//   1. CI（release のワークフロー）が、タグからインストーラーを作って、配布元の app/<版>/ に置く（まだ、どのアプリにも届かない）
//   2. ここで、そのファイルを取ってきて、手元にある更新用の鍵で署名し、release/latest.json（更新のお知らせファイル）を作る
//   3. release/latest.json をコミットして push すると、CI（release-publish）が配布元の app/latest.json に置く → 配布済みのアプリに届く
// アプリ本体の更新用の鍵は、CI には置かない。だから、(2) の署名が無いかぎり、配布済みのアプリは更新を受け付けない。
//
// 署名するのは、OS ごとの更新ファイル：Windows は -setup.exe、macOS はアプリを tar.gz にまとめたもの（.app.tar.gz）。
// macOS 版が universal（Apple シリコンと Intel の両方で動く1つのアプリ）なら、署名は1回で、お知らせファイルには
// darwin-aarch64 と darwin-x86_64 の2つが、同じファイルを指して入る。
// 配布元に macOS のファイルが無いとき（Apple の Secrets が未登録で、CI が Mac のジョブを飛ばしたとき）は、Windows だけのお知らせファイルになる。
//
// 鍵のパスワードは、環境変数 TAURI_SIGNING_PRIVATE_KEY_PASSWORD で渡す（npm run app:build と同じ。README「署名用の鍵とパスワード」）。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canSignUpdates, ROOT, signUpdateFile, UPDATER_KEY } from './lib/keys.mjs'
import { buildLatest, droppedPlatforms, latestProblems, RELEASE_OS, updaterFiles } from './lib/release-files.mjs'

const args = process.argv.slice(2)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const stop = (message) => {
  console.error(message)
  process.exit(1)
}

const conf = JSON.parse(readFileSync(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'))
const endpoint = conf.plugins?.updater?.endpoints?.[0] ?? ''
const LATEST = join(ROOT, 'release', 'latest.json')

/** 配布元の app/ の URL（更新のお知らせファイルの URL から決まる） */
function appBase() {
  let url
  try {
    url = new URL(endpoint)
  } catch {
    url = undefined
  }
  if (!url || url.protocol !== 'https:' || url.hostname.endsWith('.invalid') || !url.pathname.endsWith('/latest.json')) {
    stop('更新の配布元が、まだ設定されていません。先に npm run dist:configure -- <配布元のドメイン> を実行してください（README「配布元（AWS）を作る」）。')
  }
  return endpoint.slice(0, -'/latest.json'.length)
}

const newer = (a, b) => {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i]
  return false
}

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' })
  return res.ok ? res.json() : undefined
}

// ---- check：公開してよい形かを確かめる（CI） ----

async function check() {
  if (!existsSync(LATEST)) stop('release/latest.json がありません。')
  const base = appBase()
  const latest = JSON.parse(readFileSync(LATEST, 'utf8'))
  // 版の番号、署名があること、更新ファイルが、この配布元の、その版の場所にあるものだけであること
  const problems = latestProblems(latest, base)
  if (problems.length) stop(problems.join('\n'))
  const platforms = Object.entries(latest.platforms)
  for (const [platform, entry] of platforms) {
    const res = await fetch(entry.url, { method: 'HEAD' })
    if (!res.ok) stop(`${platform} の更新ファイルが、配布元にありません（HTTP ${res.status}）：${entry.url}`)
  }
  const published = await getJson(endpoint)
  if (published?.version && !newer(latest.version, published.version) && latest.version !== published.version) {
    stop(`いま公開している版（${published.version}）より古い版（${latest.version}）は、公開できません。`)
  }
  // 届け先が減るのは、手元の署名のとき（--allow-missing）に決めたこと。ここでは止めずに、目に付くように知らせる
  const dropped = droppedPlatforms(published, platforms.map(([p]) => p))
  if (dropped.length) {
    const note = `いま公開している版（${published.version}）では届けていた環境が、今回は入っていません：${dropped.join('、')}。その環境のアプリには、この版は届きません。`
    console.log(process.env.GITHUB_ACTIONS ? `::warning title=届け先が減っています::${note}` : note)
  }
  console.log(`release/latest.json は、公開できる形です（版 ${latest.version}、対象：${platforms.map(([p]) => p).join('、')}）。`)
}

// ---- sign：CI が作ったファイルに、手元の鍵で署名する ----

async function sign() {
  const base = appBase()
  const version = option('--version') ?? conf.version
  const notesFile = option('--notes')

  // 鍵とパスワードを、先に確かめる
  if (!process.env.TAURI_SIGNING_PRIVATE_KEY && !existsSync(UPDATER_KEY)) stop(`更新用の鍵がありません: ${UPDATER_KEY}`)
  const env = { ...process.env, TAURI_SIGNING_PRIVATE_KEY: process.env.TAURI_SIGNING_PRIVATE_KEY ?? readFileSync(UPDATER_KEY, 'utf8').trim() }
  if (!canSignUpdates(env)) {
    stop(
      [
        '更新用の鍵のパスワードが、環境変数 TAURI_SIGNING_PRIVATE_KEY_PASSWORD に入っていないか、違っています。',
        '次のコマンドで入れてから、同じ端末でもう一度実行してください（入力は画面に出ません）。',
        "  PowerShell:  $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host -AsSecureString '更新用の鍵のパスワード')).Password",
        '  bash / zsh:  read -rs TAURI_SIGNING_PRIVATE_KEY_PASSWORD && export TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
      ].join('\n'),
    )
  }

  // CI が置いた、その版のファイルの一覧
  const manifests = (await Promise.all(RELEASE_OS.map((os) => getJson(`${base}/${version}/manifest-${os}.json`)))).filter(Boolean)
  if (manifests.length === 0) {
    stop(`配布元に、版 ${version} のファイルがありません（${base}/${version}/）。\n先に、タグ v${version} を push して、GitHub の release のワークフローが終わるのを待ってください。`)
  }
  let items
  try {
    items = updaterFiles(manifests, version)
  } catch (error) {
    stop(error.message)
  }
  if (items.length === 0) stop('署名するファイルが、1つもありませんでした。')

  // 届け先が減っていないかを、ファイルを取る前に確かめる。
  // Mac のジョブがまだ終わっていないうちに署名すると、Windows だけのお知らせファイルができてしまうため
  const previous = existsSync(LATEST) ? JSON.parse(readFileSync(LATEST, 'utf8')) : undefined
  const dropped = droppedPlatforms(previous, items.flatMap((item) => item.platforms))
  if (dropped.length && !args.includes('--allow-missing')) {
    stop(
      [
        `前に作ったお知らせファイル（release/latest.json、版 ${previous.version}）では届けていた環境の更新ファイルが、配布元にありません：${dropped.join('、')}`,
        'GitHub の release のワークフローで、その OS のジョブが、まだ終わっていないか、失敗しているか、飛ばされています。',
        '（macOS のジョブは、Apple の Secrets がそろっていないと飛ばされます。docs/setup/mac-signing.md）',
        '終わるのを待つか、直してから、もう一度実行してください。',
        'その環境には届けない、と決めたときは、--allow-missing を付けて実行してください（npm run release:sign -- --allow-missing）。',
      ].join('\n'),
    )
  }
  if (!manifests.some((manifest) => manifest.os === 'macos')) {
    console.log('macOS のファイルは、配布元にありません（Mac のジョブが、飛ばされたか、まだ終わっていないか、失敗しています）。この版は、macOS には届きません。')
  }

  const work = mkdtempSync(join(tmpdir(), 'multiaichat-release-'))
  const signed = []
  try {
    for (const item of items) {
      const url = `${base}/${version}/${encodeURIComponent(item.file)}`
      process.stdout.write(`${item.file} を取っています… `)
      const res = await fetch(url, { cache: 'no-store' })
      if (!res.ok) stop(`\n取れませんでした（HTTP ${res.status}）：${url}`)
      const bytes = Buffer.from(await res.arrayBuffer())
      // 途中で壊れていないこと（CI が作ったときの値と同じこと）を確かめる
      if (createHash('sha256').update(bytes).digest('hex') !== item.sha256) stop('\n取ってきたファイルが、CI が作ったものと違います（途中で壊れたか、置き換えられています）。署名しません。')
      const file = join(work, item.file)
      writeFileSync(file, bytes)
      const signature = signUpdateFile(file, env, version)
      console.log('署名しました')
      signed.push({ platforms: item.platforms, signature, url })
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }

  const latest = buildLatest({
    version,
    notes: notesFile ? readFileSync(notesFile, 'utf8').trim() : previous?.version === version ? (previous.notes ?? '') : '',
    signed,
  })
  const platforms = latest.platforms
  mkdirSync(join(ROOT, 'release'), { recursive: true })
  writeFileSync(LATEST, JSON.stringify(latest, null, 2) + '\n')

  console.log(`\nrelease/latest.json を作りました（版 ${version}、対象：${Object.keys(platforms).join('、')}${latest.notes ? '' : '、更新内容：なし（--notes で渡せます）'}）。`)
  console.log('公開するには、コミットして push してください（push すると、配布済みのアプリに届きはじめます）：')
  console.log(`  git add release/latest.json`)
  console.log(`  git commit -m "版 ${version} を公開する"`)
  console.log('  git push')
}

if (args[0] === 'check') await check()
else await sign()
