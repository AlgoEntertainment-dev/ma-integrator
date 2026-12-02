// 0.6.24：デザインモード。内蔵ブラウザの人のタブで選んだ部品を、会話の欄に入れる文にする（計算だけ）。
// 中身は、どれもページが書いた文字。人が送る前に見て直せる、入力欄にだけ入れる（勝手には送らない）。

import { t } from '../i18n'
import type { BrowserTabView, PickedElement } from './platform'

/** 中の文字に、どれだけ続けて ` があっても閉じない、コードの囲み */
function fence(body: string): string {
  const runs = body.match(/`+/g) ?? []
  const longest = runs.reduce((n, r) => Math.max(n, r.length), 0)
  return '`'.repeat(Math.max(3, longest + 1))
}

/** 選んだ部品を、AI に渡す文にする */
export function pickedText(el: PickedElement): string {
  const p = t.browser.pick
  const lines = [p.intro]
  const page = [el.title, el.url].filter(Boolean).join(' ')
  if (page) lines.push(`- ${p.page}: ${page}`)
  if (el.selector) lines.push(`- ${p.selector}: ${el.selector}`)
  if (el.size) lines.push(`- ${p.size}: ${el.size}`)
  if (el.style) lines.push(`- ${p.style}: ${el.style}`)
  const text = el.text.replace(/\s+/g, ' ').trim()
  if (text) lines.push(`- ${p.text}: ${text.slice(0, 200)}`)
  if (el.html) {
    const f = fence(el.html)
    lines.push(`- ${p.html}:`, `${f}html`, el.html, f)
  }
  return lines.join('\n')
}

/** 入力欄の文に、足す（書いてあれば、1行あける） */
export function appendPicked(current: string, el: PickedElement): string {
  const add = pickedText(el)
  return current.trim() ? `${current.replace(/\s+$/, '')}\n\n${add}\n` : `${add}\n`
}

/** 選ぶタブ：人のタブのうち、いちばん新しいもの（なければ undefined） */
export function latestHumanTab(tabs: BrowserTabView[]): string | undefined {
  const human = tabs.filter((tab) => tab.owner.kind === 'human').map((tab) => tab.tab)
  const num = (s: string): number => Number(s.replace(/^human-/, '')) || 0
  return human.sort((a, b) => num(b) - num(a))[0]
}
