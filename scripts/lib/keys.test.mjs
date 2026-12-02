// 署名用の鍵の部品と、鍵を作る・反映するスクリプトのテスト。
// 本物の鍵には触らない：一時フォルダの中に、テスト用の鍵と、設定ファイルの写しを作って確かめる。
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyPublicKeys,
  applySigningPlan,
  buildSkipsUpdateSigning,
  canSignUpdates,
  createUpdaterKey,
  datedSuffix,
  replaceKeeping,
  ROOT,
  signingPlan,
  updaterKeyHasNoPassword,
} from './keys.mjs'

const PASSWORD = '-テスト用 の pass word-'

let dir
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'multiaichat-keys-test-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** スクリプトを、テスト用の鍵の場所で動かす（パスワードは標準入力から） */
function runScript(script, args, input, env = {}) {
  const { CI: _ci, TAURI_SIGNING_PRIVATE_KEY: _key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: _password, ...rest } = process.env
  return spawnSync(process.execPath, [join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    input,
    encoding: 'utf8',
    env: {
      ...rest,
      UPDATER_SIGNING_KEY: join(dir, 'tauri', 'updater.key'),
      ...env,
    },
  })
}

describe('前の鍵を、日付つきの名前で残す', () => {
  it('同じ日に2回目なら、別の名前にする（前に残したものも上書きしない）', () => {
    const taken = new Set(['a.key.2026-11-17', 'a.key.pub.2026-11-17-2'])
    const exists = (path) => taken.has(path)
    expect(datedSuffix(['b.key'], '2026-11-17', exists)).toBe('2026-11-17')
    expect(datedSuffix(['a.key', 'a.key.pub'], '2026-11-17', exists)).toBe('2026-11-17-3')
  })

  it('新しい鍵を決まった場所に置き、前の鍵は中身をそのままに名前だけ変える', () => {
    const target = join(dir, 'k.key')
    writeFileSync(target, 'old-1')
    writeFileSync(`${target}.pub`, 'old-pub-1')
    for (const round of [2, 3]) {
      writeFileSync(`${target}.new`, `new-${round}`)
      writeFileSync(`${target}.new.pub`, `new-pub-${round}`)
      replaceKeeping(
        [
          { fresh: `${target}.new`, target },
          { fresh: `${target}.new.pub`, target: `${target}.pub` },
        ],
        '2026-11-17',
      )
    }
    expect(readFileSync(target, 'utf8')).toBe('new-3')
    expect(readFileSync(`${target}.pub`, 'utf8')).toBe('new-pub-3')
    expect(readFileSync(`${target}.2026-11-17`, 'utf8')).toBe('old-1')
    expect(readFileSync(`${target}.pub.2026-11-17`, 'utf8')).toBe('old-pub-1')
    expect(readFileSync(`${target}.2026-11-17-2`, 'utf8')).toBe('new-2')
    expect(readFileSync(`${target}.pub.2026-11-17-2`, 'utf8')).toBe('new-pub-2')
    expect(readdirSync(dir)).toHaveLength(6)
  })

  it('前の鍵が無ければ、置くだけ', () => {
    writeFileSync(join(dir, 'fresh'), 'x')
    expect(replaceKeeping([{ fresh: join(dir, 'fresh'), target: join(dir, 'k.pem') }])).toEqual([])
    expect(readdirSync(dir)).toEqual(['k.pem'])
  })
})

describe('アプリ本体の更新用の鍵（パスワード付き）', () => {
  it('作った鍵は、正しいパスワードでだけ署名できる。パスワードは鍵のファイルに入らない', () => {
    const path = join(dir, 'updater.key')
    createUpdaterKey(path, PASSWORD)
    const key = readFileSync(path, 'utf8')
    expect(readFileSync(`${path}.pub`, 'utf8').trim()).not.toBe('')
    expect(Buffer.from(key, 'base64').toString('utf8')).not.toContain(PASSWORD)

    const env = (password) => ({ ...process.env, TAURI_SIGNING_PRIVATE_KEY: key.trim(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password })
    expect(canSignUpdates(env(PASSWORD))).toBe(true)
    expect(canSignUpdates(env('ちがう'))).toBe(false)
    expect(canSignUpdates(env(undefined))).toBe(false)
    expect(updaterKeyHasNoPassword(key)).toBe(false)
  }, 120_000)

  it('更新ファイルを作らないビルド（CI と同じ作り方）は、署名が要らないと分かる', () => {
    // ふつうのビルドは、署名が要る
    expect(buildSkipsUpdateSigning(['build'])).toBe(false)
    expect(buildSkipsUpdateSigning(['build', '--target', 'x86_64-pc-windows-msvc'])).toBe(false)
    // リポジトリにある、CI 用の設定
    expect(buildSkipsUpdateSigning(['build', '--config', 'src-tauri/tauri.ci.conf.json'])).toBe(true)
    expect(buildSkipsUpdateSigning(['build', '--config=src-tauri/tauri.ci.conf.json', '--target', 'universal-apple-darwin'])).toBe(true)
    expect(buildSkipsUpdateSigning(['build', '-c', '{"bundle":{"createUpdaterArtifacts":false}}'])).toBe(true)
    // 関係のない設定、読めない設定は、数えない。あとに書いた設定が勝つ
    const other = join(dir, 'other.json')
    writeFileSync(other, JSON.stringify({ bundle: { active: true } }))
    expect(buildSkipsUpdateSigning(['build', '--config', other])).toBe(false)
    expect(buildSkipsUpdateSigning(['build', '--config', join(dir, 'ない.json')])).toBe(false)
    expect(buildSkipsUpdateSigning(['build', '--config', 'src-tauri/tauri.ci.conf.json', '--config', '{"bundle":{"createUpdaterArtifacts":true}}'])).toBe(false)
  })
})

describe('with-cargo が、更新用の鍵を渡すのは、署名する build だけ', () => {
  const FAKE = 'テスト用の鍵の中身（本物ではない）'
  const withKey = () => ({ PATH: 'x', TAURI_SIGNING_PRIVATE_KEY: FAKE, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' })

  it('開発用の起動（tauri dev）と cargo のコマンドには、鍵もパスワードも渡さない。環境変数にあっても外す', () => {
    for (const [command, args] of [
      ['tauri', ['dev']],
      ['tauri', ['android', 'dev']],
      ['cargo', ['test', '--workspace']],
      ['tauri', ['build', '--config', 'src-tauri/tauri.ci.conf.json']],
    ]) {
      expect(signingPlan(command, args)).toBe('strip')
      let read = 0
      const env = applySigningPlan(signingPlan(command, args), withKey(), () => {
        read++
        return FAKE
      })
      expect(Object.keys(env)).toEqual(['PATH'])
      // 既定の置き場所の鍵のファイルも、読まない
      expect(read).toBe(0)
    }
  })

  it('署名する tauri build では、環境変数に無ければ、既定の置き場所の鍵を入れる', () => {
    expect(signingPlan('tauri', ['build'])).toBe('sign')
    expect(applySigningPlan('sign', { PATH: 'x' }, () => FAKE).TAURI_SIGNING_PRIVATE_KEY).toBe(FAKE)
    // 環境変数にあれば、それを使う（ファイルは読まない）
    expect(applySigningPlan('sign', { TAURI_SIGNING_PRIVATE_KEY: 'env' }, () => FAKE).TAURI_SIGNING_PRIVATE_KEY).toBe('env')
    // 鍵のファイルが無ければ、入れない
    expect('TAURI_SIGNING_PRIVATE_KEY' in applySigningPlan('sign', {}, () => undefined)).toBe(false)
  })

  it('そのほかのコマンド（tauri signer など）は、ファイルから入れない。利用者が入れたものは、そのまま', () => {
    expect(signingPlan('tauri', ['signer', 'sign', 'a.txt'])).toBe('keep')
    expect(applySigningPlan('keep', {}, () => FAKE)).toEqual({})
    expect(applySigningPlan('keep', withKey(), () => FAKE)).toEqual(withKey())
  })
})


describe('公開鍵を、アプリの設定に反映する', () => {
  /** リポジトリの設定ファイルの写しを作る */
  function copyOfRepo() {
    const root = join(dir, 'repo')
    mkdirSync(join(root, 'src-tauri'), { recursive: true })
    cpSync(join(ROOT, 'src-tauri', 'tauri.conf.json'), join(root, 'src-tauri', 'tauri.conf.json'))
    return root
  }
  const readConf = (root) => JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'))

  it('更新用の公開鍵だけを書き換え、ほかの設定は変えない', () => {
    const root = copyOfRepo()
    const before = readConf(root)

    expect(applyPublicKeys({ root, updaterPublicKey: 'NEW-UPDATER-PUBLIC-KEY\n' })).toBe(true)

    const conf = readConf(root)
    expect(conf.plugins.updater.pubkey).toBe('NEW-UPDATER-PUBLIC-KEY')
    // ほかの設定（配布元のURLなど）は変えない
    expect({ ...conf, plugins: { ...conf.plugins, updater: { ...conf.plugins.updater, pubkey: before.plugins.updater.pubkey } } }).toEqual(before)

    // もう一度実行しても、同じ結果（変更なし）
    expect(applyPublicKeys({ root, updaterPublicKey: 'NEW-UPDATER-PUBLIC-KEY' })).toBe(false)
  })

  it('公開鍵が空なら、何も書き換えない', () => {
    const root = copyOfRepo()
    const before = readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')
    expect(() => applyPublicKeys({ root, updaterPublicKey: '  \n' })).toThrow()
    expect(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')).toBe(before)
  })
})

describe('npm run keys:generate（スクリプト全体）', () => {
  it('更新用の鍵をパスワード付きで作り、前の鍵は日付つきの名前で残す。パスワードは出力にもファイルにも出ない', () => {
    const updater = join(dir, 'tauri', 'updater.key')
    mkdirSync(join(dir, 'tauri'))
    writeFileSync(updater, 'old-updater')
    writeFileSync(`${updater}.pub`, 'old-updater-pub')

    const result = runScript('keys.mjs', ['generate', '--password-stdin'], [PASSWORD, PASSWORD].join('\n'))
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).not.toContain(PASSWORD)
    expect(result.stdout).toContain('npm run keys:apply')

    // 前の鍵は、中身そのままで残っている
    const old = readdirSync(join(dir, 'tauri')).filter((file) => /\.\d{4}-\d{2}-\d{2}$/.test(file))
    expect(old).toHaveLength(2)
    expect(readFileSync(join(dir, 'tauri', old.find((file) => !file.includes('.pub'))), 'utf8')).toBe('old-updater')
    // 作業用のファイルは残らない
    expect(readdirSync(join(dir, 'tauri')).filter((file) => file.includes('.new'))).toEqual([])

    // 新しい鍵は、そのパスワードでだけ使える
    const key = readFileSync(updater, 'utf8').trim()
    expect(Buffer.from(key, 'base64').toString('utf8')).not.toContain(PASSWORD)
    expect(canSignUpdates({ ...process.env, TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: PASSWORD })).toBe(true)
    expect(canSignUpdates({ ...process.env, TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'ちがう' })).toBe(false)
  }, 120_000)

  it('2回の入力が合わなければ、何も作らず、いまの鍵もそのまま', () => {
    const updater = join(dir, 'tauri', 'updater.key')
    mkdirSync(join(dir, 'tauri'))
    writeFileSync(updater, 'old-updater')
    const result = runScript('keys.mjs', ['generate', '--password-stdin'], 'abc\nabd\n')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('2回の入力が合いません')
    expect(readdirSync(join(dir, 'tauri'))).toEqual(['updater.key'])
    expect(readFileSync(updater, 'utf8')).toBe('old-updater')
  })

  it('空のパスワードは受け付けない', () => {
    const result = runScript('keys.mjs', ['generate', '--password-stdin'], '\n\n')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('パスワードが空です')
    expect(existsSync(join(dir, 'tauri'))).toBe(false)
  })

  it('入力を隠せないところ（端末でないところ）では、パスワードを聞かずに止める', () => {
    const result = runScript('keys.mjs', ['generate'], 'abc\nabc\n')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('端末')
    expect(existsSync(join(dir, 'tauri'))).toBe(false)
  })

  it('カタログ用の鍵（catalog・both の指定）は、もう作らない', () => {
    for (const which of ['catalog', 'both']) {
      const result = runScript('keys.mjs', ['generate', which, '--password-stdin'], `${PASSWORD}\n${PASSWORD}\n`)
      expect(result.status, which).toBe(1)
      expect(result.stderr).toContain('カタログ用の鍵は、0.5.4 から使いません')
    }
    expect(existsSync(join(dir, 'tauri'))).toBe(false)
  })
})

describe('npm run keys:apply（鍵の確認まで）', () => {
  it('更新用の鍵が無ければ、反映せずに止める', () => {
    const result = runScript('keys.mjs', ['apply'], '')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('更新用の鍵がありません')
  })

  it('使い方の違うコマンドは、使い方を出して止める', () => {
    const result = runScript('keys.mjs', [], '')
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('使い方')
  })
})
