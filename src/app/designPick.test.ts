import { describe, expect, it } from 'vitest'
import { appendPicked, latestHumanTab, pickedText } from './designPick'
import type { BrowserTabView, PickedElement } from './platform'

const el: PickedElement = {
  url: 'https://shop.example/cart',
  title: 'カート',
  selector: '#buy > button.primary',
  tag: 'button',
  html: '<button class="primary">買う</button>',
  text: '  買う\n ',
  style: 'color: rgb(255, 255, 255)',
  size: '120x40',
}

describe('0.6.24：デザインモード', () => {
  it('選んだ部品を、場所・見た目・HTML の入った文にする', () => {
    const text = pickedText(el)
    expect(text).toContain('https://shop.example/cart')
    expect(text).toContain('#buy > button.primary')
    expect(text).toContain('color: rgb(255, 255, 255)')
    expect(text).toContain('```html\n<button class="primary">買う</button>\n```')
    expect(text).toContain(': 買う')
  })

  it('HTML の中に ``` があっても、囲みが途中で閉じない', () => {
    const text = pickedText({ ...el, html: '<pre>```js\nx\n```</pre>' })
    expect(text).toContain('````html\n<pre>```js\nx\n```</pre>\n````')
  })

  it('書きかけの文のあとに、1行あけて足す', () => {
    expect(appendPicked('', el).startsWith(pickedText(el))).toBe(true)
    const next = appendPicked('このボタンを赤くして  \n', el)
    expect(next.startsWith('このボタンを赤くして\n\n')).toBe(true)
  })

  it('選ぶタブは、人のタブのうち、いちばん新しいもの', () => {
    const tab = (name: string, kind: 'human' | 'ai'): BrowserTabView =>
      ({ tab: name, owner: kind === 'human' ? { kind } : { kind, runId: 'r', taskId: 't' }, url: '', host: '', paused: false, stopped: false }) as unknown as BrowserTabView
    expect(latestHumanTab([tab('human-2', 'human'), tab('human-10', 'human'), tab('ai-r-t', 'ai')])).toBe('human-10')
    expect(latestHumanTab([tab('ai-r-t', 'ai')])).toBeUndefined()
  })
})
