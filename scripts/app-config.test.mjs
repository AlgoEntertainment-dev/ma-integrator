import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyAppConfig, checkAppConfig, readAppConfig } from './lib/app-config.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
// 公開のリポジトリの写しには、自動修正のワークフローを入れない（scripts/public-snapshot.mjs）
const AUTO_FIX = join('.github', 'workflows', 'auto-fix.yml')
const HAS_AUTO_FIX = existsSync(join(ROOT, AUTO_FIX))

describe('アプリの名前の設定（app.config.json）', () => {
  let dir
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'app-config-test-'))
    for (const path of ['app.config.json', 'index.html', join('src-tauri', 'tauri.conf.json'), join('mobile', 'src-tauri', 'Info.ios.plist'), ...(HAS_AUTO_FIX ? [AUTO_FIX] : [])]) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      cpSync(join(ROOT, path), join(dir, path))
    }
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('リポジトリのファイルは、設定とずれていない', () => {
    expect(checkAppConfig(readAppConfig(ROOT))).toEqual([])
    expect(applyAppConfig(ROOT, { write: false })).toEqual([])
  })

  it('設定を変えると、Tauri の設定・ページの題名・指示文が変わる', () => {
    const config = { ...readAppConfig(dir), displayName: 'あたらしい名前', mobileDisplayName: 'スマホの名前', productName: 'NewName', identifier: 'com.example.newname', shortDescription: '説明' }
    writeFileSync(join(dir, 'app.config.json'), JSON.stringify(config))
    const changed = applyAppConfig(dir)
    expect(changed).toEqual(expect.arrayContaining([join('src-tauri', 'tauri.conf.json'), 'index.html']))
    const conf = JSON.parse(readFileSync(join(dir, 'src-tauri', 'tauri.conf.json'), 'utf8'))
    // 0.6.20：Tauri の productName は、人に見える名前（アプリと機能・スタートメニュー・窓）
    expect(conf.productName).toBe('あたらしい名前')
    expect(conf.identifier).toBe('com.example.newname')
    // 窓は、前の版のデータを引き継いでから作る（lib.rs の setup）
    expect(conf.app.windows.map((w) => w.create)).toEqual([false, false])
    expect(conf.app.windows.map((w) => w.title)).toEqual(['あたらしい名前（エンジン）', 'あたらしい名前'])
    expect(conf.bundle.shortDescription).toBe('説明')
    expect(readFileSync(join(dir, 'index.html'), 'utf8')).toContain('<title>あたらしい名前</title>')
    expect(readFileSync(join(dir, 'mobile', 'src-tauri', 'Info.ios.plist'), 'utf8')).toMatch(/<key>CFBundleDisplayName<\/key>\s*<string>スマホの名前<\/string>/)
    if (HAS_AUTO_FIX) expect(readFileSync(join(dir, AUTO_FIX), 'utf8')).toContain('デスクトップアプリ「あたらしい名前」')
    // もう一度反映しても、何も変わらない
    expect(applyAppConfig(dir)).toEqual([])
  })

  it('形のおかしい設定は、理由を付けて断る', () => {
    const base = readAppConfig(ROOT)
    expect(checkAppConfig({ ...base, productName: 'New Name' })).not.toEqual([])
    expect(checkAppConfig({ ...base, identifier: 'newname' })).not.toEqual([])
    expect(checkAppConfig({ ...base, mobileIdentifier: base.identifier })).not.toEqual([])
    expect(checkAppConfig({ ...base, displayName: '' })).not.toEqual([])
    // 0.6.20：見える名前は、入れる場所のフォルダの名前にもなる
    expect(checkAppConfig({ ...base, displayName: 'A/B' })).not.toEqual([])
    expect(checkAppConfig({ ...base, displayName: 'A:B' })).not.toEqual([])
    expect(checkAppConfig({ ...base, displayName: ' MA' })).not.toEqual([])
    expect(checkAppConfig({ ...base, displayName: 'MA Integration' })).toEqual([])
  })
})
