import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// 0.6.22：新しく開く窓を、画面の使える広さ（タスクバーを除く）に収める。
// 窓の大きさを実際に測るのは、この PC での試し（DECISIONS「0.6.22」）。ここでは、窓を作る所が、収める手順を通っているかを見る。
const root = fileURLToPath(new URL('..', import.meta.url))
const lib = readFileSync(`${root}src-tauri/src/lib.rs`, 'utf8')
const browser = readFileSync(`${root}src-tauri/src/browser.rs`, 'utf8')

describe('窓を画面に収める（fit_on_screen）', () => {
  it('真ん中に置き、はみ出すときだけ、すき間を空けて縮める', () => {
    const start = lib.indexOf('pub(crate) fn fit_on_screen')
    expect(start).toBeGreaterThanOrEqual(0)
    const body = lib.slice(start, lib.indexOf('\n}\n', start))
    expect(body).toContain('.center()')
    expect(body).toContain('.prevent_overflow_with_margin(')
    expect(lib).toMatch(/pub\(crate\) const FIT_MARGIN: f64 = \d+\.0;/)
  })

  it('画面の窓は、起動のときも、トレイから作り直すときも、収める', () => {
    expect(lib).toContain('if config.label == MAIN { fit_on_screen(builder) } else { builder }')
    expect(lib).toMatch(/fit_on_screen\(WebviewWindowBuilder::new\(app, MAIN,/)
  })

  it('開いたものの窓と、内蔵ブラウザのタブも、収める', () => {
    expect(lib).toMatch(/fit_on_screen\(WebviewWindowBuilder::new\(app, &label, WebviewUrl::External\(parsed\)\)\)/)
    expect(browser).toContain('crate::fit_on_screen(builder)')
  })

  it('窓を作る所は、ここで見ている所だけ（増えたら、収めるかを決めてから、このテストを直す）', () => {
    // 内蔵ブラウザの小さい窓（ログインの窓など）は、ページが決めた大きさと場所のまま
    expect(lib.match(/WebviewWindowBuilder::(new|from_config)\(/g)).toHaveLength(3)
    expect(browser.match(/WebviewWindowBuilder::new\(/g)).toHaveLength(2)
  })
})
