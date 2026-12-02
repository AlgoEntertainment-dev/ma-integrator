import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { crashedConversations, clearCrashed, firstOpenable, isCrashed } from '../app/crashes'
import { lastError } from '../app/report'
import { ErrorBoundary } from './ErrorBoundary'

// 0.6.8（A）：失敗を受け止める所。React のサーバー描画では受け止めが動かないので、
// わざと失敗させたときに React が呼ぶ順（getDerivedStateFromError → componentDidCatch → render）を、そのままなぞる

function fail(props: ConstructorParameters<typeof ErrorBoundary>[0], error: unknown, stack: string): string {
  const b = new ErrorBoundary(props)
  b.state = ErrorBoundary.getDerivedStateFromError(error)
  b.componentDidCatch(error, { componentStack: stack })
  return renderToStaticMarkup(b.render() as never)
}

describe('失敗を受け止める所', () => {
  it('失敗していなければ、中身をそのまま出す', () => {
    const b = new ErrorBoundary({ section: 'transcript', children: 'ok' })
    expect(b.render()).toBe('ok')
  })

  it('会話の本文が失敗したら、その区切りだけ「表示できませんでした」と、再読み込み・この会話を閉じる・報告用の情報を写すを出す', () => {
    const html = fail({ section: 'transcript', convId: 'c1', crashConv: true }, new TypeError("Cannot read properties of undefined (reading 'toLocaleString')"), '\n    at Broken\n    at Transcript')
    expect(html).toContain('表示できませんでした')
    expect(html).toContain('「会話の本文」を表示できませんでした')
    expect(html).toContain('toLocaleString')
    expect(html).toContain('再読み込み')
    expect(html).toContain('この会話を閉じる')
    expect(html).toContain('報告用の情報を写す')
    expect(lastError()?.where).toBe('会話の本文 / Broken < Transcript')
    // 次の起動で、自動では開かない
    expect(isCrashed('c1')).toBe(true)
    expect(firstOpenable(['c1', 'c2'])).toBe('c2')
    expect(firstOpenable(['c1'])).toBeNull()
    clearCrashed('c1')
    expect(crashedConversations()).not.toContain('c1')
  })

  it('差分のように、開いたときだけ描く区切りの失敗では、会話を「自動では開かない」にしない', () => {
    fail({ section: 'diff', convId: 'c3' }, new Error('x'), '\n    at DiffView')
    expect(isCrashed('c3')).toBe(false)
  })

  it('設定の窓が失敗したら、窓のまま出して「閉じる」を出す。会話の外では「この会話を閉じる」を出さない', () => {
    const html = fail({ section: 'settings', variant: 'overlay', onClose: () => undefined }, new Error('x'), '\n    at SettingsDialog')
    expect(html).toContain('class="overlay"')
    expect(html).toContain('閉じる')
    expect(html).not.toContain('この会話を閉じる')
  })

  it('throw null のような、エラーでないものを投げても受け止める', () => {
    const html = fail({ section: 'app', variant: 'page' }, null, '')
    expect(html).toContain('画面を表示できませんでした')
  })
})
