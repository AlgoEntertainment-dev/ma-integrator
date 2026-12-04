import { describe, expect, it } from 'vitest'
import { ja } from '../i18n/ja'
import { en } from '../i18n/en'
import mcpPages from '../../providers/mcp-pages.json'
import { GOOGLE_APP_PASSWORDS, MAIL_PRESETS } from './vault'

describe('0.6.65：保管したログインの欄', () => {
  it('受け箱の種類は、名前と手引きが日本語と英語にあり、暗号の番号（993）でつなぐ', () => {
    for (const preset of MAIL_PRESETS) {
      for (const dict of [ja, en]) {
        expect(dict.vault.presets[preset.id], preset.id).toBeTruthy()
        expect(dict.vault.presetHints[preset.id], preset.id).toBeTruthy()
      }
      expect(preset.port).toBe(993)
    }
    // Outlook は、アプリ パスワードで読めないので、入れない
    expect(MAIL_PRESETS.some((p) => /outlook|office365/.test(p.host))).toBe(false)
  })

  it('Google のアプリ パスワードのページは、開いてよいページの一覧にある', () => {
    expect(mcpPages).toContain(GOOGLE_APP_PASSWORDS)
  })

  it('エラーの名前は、日本語と英語で同じ', () => {
    expect(Object.keys(en.vault.errors)).toEqual(Object.keys(ja.vault.errors))
  })
})
