// 公開のリポジトリ（AlgoEntertainment-dev/ma-integrator）に送る写しを作る。履歴は入れない。
// 使い方： node scripts/public-snapshot.mjs <出力先のフォルダ（まだ無い場所）>
//
// - いまのコミット（HEAD）の中身だけを使う。コミットしていない変更は、入らない
// - 内部の記録・画面の確かめの写し・秘密を使う自動の仕組みは、外す（下の EXCLUDE）
// - ワークフローは、秘密を使わないもの（KEEP_WORKFLOWS）だけを残す
// - README の頭に、scripts/public/README.header.md を足す
// - 消すのは、自分で作った出力先の中だけ。リンクはたどらない（rmSync は、リンクそのものを消す）
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const EXCLUDE = [
  'DECISIONS.md',
  'ISSUES.md',
  'docs/progress.md',
  'docs/ui-review',
  // 記事の下書き（持ち主が自分の名前で出す。【 】が残っている）
  'docs/promo',
  // 登録した API キーの末尾4文字が写っている
  'docs/images/english-settings.png',
  // 自動の見張り（API キーを使う。テストは、外すワークフローを読む）
  'automation',
  '.github/dependabot.yml',
]

export const KEEP_WORKFLOWS = ['build-windows.yml', 'build-server.yml', 'ci.yml', 'tests.yml']

const root = fileURLToPath(new URL('..', import.meta.url))

function main() {
  const out = process.argv[2]
  if (!out) {
    console.error('使い方: node scripts/public-snapshot.mjs <出力先のフォルダ（まだ無い場所）>')
    process.exit(2)
  }
  const dir = resolve(out)
  if (existsSync(dir)) {
    console.error(`出力先が、もうあります（消さずに止めます）：${dir}`)
    process.exit(1)
  }
  mkdirSync(dir, { recursive: true })
  const name = `.snapshot-${Date.now()}.tar`
  const tar = join(dir, '..', name)
  execFileSync('git', ['archive', '--format=tar', '-o', tar, 'HEAD'], { cwd: root, stdio: 'inherit' })
  // GNU tar（Git for Windows）は「C:」を、ほかの PC の名前と読む。コロンの無い、相対のパスで渡す
  execFileSync('tar', ['-xf', `../${name}`], { cwd: dir, stdio: 'inherit' })
  rmSync(tar)

  for (const path of EXCLUDE) {
    const target = join(dir, path)
    if (existsSync(target) || isLink(target)) rmSync(target, { recursive: true, force: true })
  }
  const workflows = join(dir, '.github', 'workflows')
  for (const file of readdirSync(workflows)) {
    if (!KEEP_WORKFLOWS.includes(file)) rmSync(join(workflows, file), { force: true })
  }

  const header = readFileSync(join(root, 'scripts', 'public', 'README.header.md'), 'utf8')
  const readme = join(dir, 'README.md')
  // 入口（header）に、名前とアイコンがある。もとの README の頭の名前とアイコンは、「作る人向け」の見出しに替える
  const body = readFileSync(readme, 'utf8')
  const top = /^# MA Integrator\r?\n\r?\n<img [^\n]*>\r?\n\r?\n/
  if (!top.test(body)) throw new Error('README.md の頭が、思っていた形ではありません（# MA Integrator とアイコン）')
  writeFileSync(readme, header + body.replace(top, '# 作る人向けの説明 / For developers\n\n'))

  const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  console.log(`写しを作りました：${dir}（もとのコミット ${sha}）`)
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
