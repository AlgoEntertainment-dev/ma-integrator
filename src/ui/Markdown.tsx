import { memo, useEffect, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { openLink } from '../app/client'
import { t } from '../i18n'

// 返事の Markdown 表示：見出し・表・箇条書き・コードの枠（言語ごとの色分けと、コピーのボタン）。
//
// 安全の決まり：
// - 生の HTML は表示しない。react-markdown は、HTML を解釈する仕組み（rehype-raw）を足さないかぎり、
//   本文に書かれたタグを要素にしない。ここでは足していない（テストで確かめている）
// - リンクは、その場では開かない。押すと、宛先を見せて確かめてから、Rust 側が既定のブラウザで開く（https だけ）
// - 画像は読み込まない（外部への通信を、返事の中身から起こさせない）。代わりの文字と、宛先へのリンクを出す
// - CSP は変えていない

/** 要素の中の文字だけを取り出す（コードのコピーに使う） */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && 'props' in node) return textOf((node.props as { children?: ReactNode }).children)
  return ''
}

/** コードの枠：右上に、言語の名前とコピーのボタン */
function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false)
  const code = Array.isArray(children) ? children[0] : children
  const className = typeof code === 'object' && code !== null && 'props' in code ? String((code.props as { className?: string }).className ?? '') : ''
  const language = /language-([\w+#-]+)/.exec(className)?.[1] ?? ''
  const copy = (): void => {
    const text = textOf(children).replace(/\n$/, '')
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      },
      () => undefined,
    )
  }
  return (
    <div className="code-block">
      <div className="code-head">
        <span className="small muted">{language}</span>
        <button type="button" className="link small" onClick={copy}>
          {copied ? t.markdown.copied : t.markdown.copy}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  )
}

/** リンクの文字が、出典の番号（1〜2桁の数）か */
const citeLabel = (children: unknown): boolean => {
  const text = Array.isArray(children) ? children.join('') : children
  return typeof text === 'string' && /^\d{1,2}$/.test(text.trim())
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  a: ({ href, children }) =>
    href && /^https:\/\//i.test(href) ? (
      // 出典の番号（[1] など。OpenAI の検索の引用）は、目立つ札にする。押すと、宛先を見せてから開く
      <button type="button" className={citeLabel(children) ? 'link md-link md-cite' : 'link md-link'} title={href} onClick={() => openLink(href)}>
        {children}
      </button>
    ) : (
      // https でない宛先（http、メール、ファイルなど）は、開けないので、文字として出す
      <span title={href}>{children}</span>
    ),
  img: ({ src, alt }) =>
    typeof src === 'string' && /^https:\/\//i.test(src) ? (
      <button type="button" className="link md-link" title={src} onClick={() => openLink(src)}>
        {t.markdown.image(alt ?? '')}
      </button>
    ) : (
      <span>{t.markdown.image(alt ?? '')}</span>
    ),
  table: ({ children }) => (
    <div className="md-table">
      <table>{children}</table>
    </div>
  ),
}

const remarkPlugins = [remarkGfm]
const NO_PLUGINS: never[] = []

// 0.6.1（D）：コードの色分け（highlight.js）は大きいので、コードの枠がある返事を出すときに、はじめて読む。
// 読み終わるまでは、色分けなしで出し、読み終わったら描き直す
let rehypePlugins: never[] | null = null
let highlightLoad: Promise<void> | null = null
export function loadHighlight(): Promise<void> {
  highlightLoad ??= import('rehype-highlight').then((m) => {
    // 言語が書かれていないコードは、色分けしない（当て推量で、違う言語の色を付けない）
    rehypePlugins = [[m.default, { detect: false, ignoreMissing: true }]] as never[]
  })
  return highlightLoad
}
const hasCode = (text: string): boolean => /```|~~~|^( {4}|\t)\S/m.test(text)

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const [, setLoaded] = useState(rehypePlugins !== null)
  const code = hasCode(text)
  useEffect(() => {
    if (code && rehypePlugins === null) void loadHighlight().then(() => setLoaded(true))
  }, [code])
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={code && rehypePlugins ? rehypePlugins : NO_PLUGINS} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})
