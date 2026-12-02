import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Windows のインストーラーの追加の手順（src-tauri/windows/hooks.nsh）。
// NSIS で動かして確かめるのは、この PC での試し（DECISIONS「0.6.20」「0.6.21」）。ここでは、書き方の約束を守っているかを見る。
const root = fileURLToPath(new URL('..', import.meta.url))
const hooksPath = `${root}src-tauri/windows/hooks.nsh`
const bytes = readFileSync(hooksPath)
const text = bytes.toString('utf8')

// 1つの macro の中身を取り出す
function macroBody(name) {
  const start = text.indexOf(`!macro ${name}\n`)
  expect(start, name).toBeGreaterThanOrEqual(0)
  const end = text.indexOf('!macroend', start)
  return text.slice(start, end)
}

describe('インストーラーの追加の手順（hooks.nsh）', () => {
  it('Tauri の設定から読まれる', () => {
    const conf = JSON.parse(readFileSync(`${root}src-tauri/tauri.conf.json`, 'utf8'))
    expect(conf.bundle.windows.nsis.installerHooks).toBe('./windows/hooks.nsh')
  })

  it('ASCII だけで書いてある（BOM の無いファイルは、システムの文字コードで読まれるため）', () => {
    expect([...bytes].filter((b) => b > 0x7f)).toEqual([])
  })

  it('入れる場所の決まりの場所だけを、Windows の個人用のプログラムの場所（Programs の下）に移す', () => {
    const pre = macroBody('NSIS_HOOK_PREINSTALL')
    expect(pre).toContain('${If} $INSTDIR == "$LOCALAPPDATA\\${PRODUCTNAME}"')
    expect(pre).toContain('StrCpy $INSTDIR "$LOCALAPPDATA\\Programs\\${PRODUCTNAME}"')
    expect(pre).toContain('SetOutPath "$INSTDIR"')
  })

  it('前の場所で動いているアプリを、書きこむ前に確かめる（Tauri の確かめは、場所で探すため）', () => {
    const pre = macroBody('NSIS_HOOK_PREINSTALL')
    expect(pre).toContain('CheckIfAppIsRunning "$MaicMovedFrom\\${MAINBINARYNAME}.exe"')
    expect(pre).toContain('CheckIfAppIsRunning "$MaicOldDir\\${MAIC_OLD_EXE}"')
  })

  it('前の場所のプログラムは、決まったファイルだけを消し、フォルダは空のときだけ消す（全部を消す消し方はしない）', () => {
    expect(text).not.toMatch(/RMDir\s+\/r/i)
    expect(text).not.toMatch(/Delete\s+[^\n]*\*/)
    const post = macroBody('NSIS_HOOK_POSTINSTALL')
    expect(post).toContain('Delete "$MaicMovedFrom\\${MAINBINARYNAME}.exe"')
    expect(post).toContain('RMDir "$MaicMovedFrom"')
  })

  it('ショートカットは、前の場所を指しているときだけ、新しい場所に向け直す', () => {
    const post = macroBody('NSIS_HOOK_POSTINSTALL')
    for (const lnk of ['$SMPROGRAMS', '$DESKTOP', 'User Pinned\\TaskBar']) {
      expect(post).toMatch(new RegExp(`MAIC_RETARGET_SHORTCUT "[^"]*${lnk.replace(/[$\\]/g, (c) => `\\${c}`)}`))
    }
    const retarget = macroBody('MAIC_RETARGET_SHORTCUT LNK')
    expect(retarget).toContain('IsShortcutTarget "${LNK}" "$MaicMovedFrom\\${MAINBINARYNAME}.exe"')
  })

  // 0.6.51：名前を「MA Integration」から「MA Integrator」に変えた。前の名前の版を、データに触らずに片付ける
  it('前の名前（MA Integration）の版：動いていれば先に確かめ、決まったファイルと、その名前の登録だけを消す', () => {
    expect(text).toContain('!define MAIC_PREV_PRODUCT "MA Integration"')
    const pre = macroBody('NSIS_HOOK_PREINSTALL')
    expect(pre).toContain('CheckIfAppIsRunning "$MaicPrevDir\\${MAINBINARYNAME}.exe" "${MAIC_PREV_PRODUCT}"')
    const post = macroBody('NSIS_HOOK_POSTINSTALL')
    for (const f of ['${MAINBINARYNAME}.exe', 'uninstall.exe', 'THIRD-PARTY-LICENSES.md', 'THIRD-PARTY-NOTICES.txt']) expect(post).toContain(`Delete "$MaicPrevDir\\${f}"`)
    expect(post).toContain('RMDir "$MaicPrevDir"')
    expect(post).toContain('DeleteRegKey HKCU "${MAIC_PREV_UNINSTKEY}"')
    expect(post).toContain('DeleteRegKey HKCU "${MAIC_PREV_MANUPRODUCTKEY}"')
    // 作り手の鍵（Software\algoentertainment）は、新しい名前の版も使うので消さない
    expect(text).toContain('!define MAIC_PREV_MANUPRODUCTKEY "Software\\algoentertainment\\MA Integration"')
    expect(post).not.toMatch(/DeleteRegKey[^\n]*"Software\\algoentertainment"/)
  })

  it('前の名前のショートカットは、新しい名前で作り直し、タスクバーのピン留めは向け直す', () => {
    const post = macroBody('NSIS_HOOK_POSTINSTALL')
    expect(post).toContain('MAIC_RENAME_SHORTCUT "$SMPROGRAMS\\${MAIC_PREV_PRODUCT}.lnk" "$SMPROGRAMS\\${PRODUCTNAME}.lnk"')
    expect(post).toContain('MAIC_RENAME_SHORTCUT "$DESKTOP\\${MAIC_PREV_PRODUCT}.lnk" "$DESKTOP\\${PRODUCTNAME}.lnk"')
    expect(post).toContain('MAIC_RETARGET_SHORTCUT "$APPDATA\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar\\${MAIC_PREV_PRODUCT}.lnk"')
    const rename = macroBody('MAIC_RENAME_SHORTCUT OLDLNK NEWLNK')
    expect(rename).toContain('CreateShortcut "${NEWLNK}" "$INSTDIR\\${MAINBINARYNAME}.exe"')
    expect(rename).toContain('SetLnkAppUserModelId "${NEWLNK}"')
    expect(rename).toContain('Delete "${OLDLNK}"')
  })

  it('データ（会話・設定・キー）の場所には触らない', () => {
    expect(text).not.toMatch(/\$APPDATA\\\$\{BUNDLEID\}|\$LOCALAPPDATA\\\$\{BUNDLEID\}|com\.algoentertainment|com\.multiaichat\.desktop"/)
  })
})
