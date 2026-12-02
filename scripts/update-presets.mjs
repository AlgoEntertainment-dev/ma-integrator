// 0.6.46：「接続先を足す」で探せる AI のサービスの一覧（providers/presets.json）と、そのモデルと単価（providers/preset-models.json）を作る。
//
// - もとは、公開の一覧 models.dev（https://models.dev/api.json。MIT ライセンス）。各社の API の宛先・形・モデル・単価が載っている。
// - providers/presets.verified.json：私が各社の公式の文書で確かめたもの。こちらを優先し、「確かめ済み」の印を付ける。
// - このアプリに専用の実装がある接続先（OpenRouter・OpenAI・Anthropic・Google・DeepSeek・xAI・Meta）は、入れない。
// - 宛先は https だけ（この PC の中の http は、よい）。形は「OpenAI と同じ形」と「Anthropic と同じ形」だけ（ほかの形は、入れない）。
// - 利用者ごとに変わる部分（アカウントの ID など）は {名前} にして、足すときに入れてもらう。
//
// 使い方： node scripts/update-presets.mjs [api.json の場所]   （場所が無ければ、models.dev から取る）
// アプリが動いているときに、外から一覧を取ってくることは、しない（キーを送る宛先を、外のデータで変えないため）。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const SOURCE = 'https://models.dev/api.json'
const LICENSE = 'models.dev — MIT License, Copyright (c) 2025 models.dev. Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.'

/** 専用の実装があるもの（一覧に入れない） */
const BUILTIN = new Set(['openrouter', 'openai', 'anthropic', 'google', 'deepseek', 'xai', 'meta'])
/** 入れないもの：Chat Completions の口が無い（Responses の形だけ） */
const EXCLUDE = new Set(['perplexity-agent'])

/** npm の部品の名前から、API の形とキーの渡し方 */
function formatOf(npm) {
  if (npm === '@ai-sdk/openai-compatible' || npm === '@ai-sdk/openai') return { format: 'openai', auth: 'bearer' }
  if (npm === '@ai-sdk/anthropic') return { format: 'anthropic', auth: 'x-api-key' }
  return null
}

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/
const PLACEHOLDER = /\$\{([A-Z0-9_]{1,40})\}/g

/** 宛先を整える（https か、この PC の中の http。? # .. や空白は外す）。穴は {名前} */
export function cleanUrl(raw) {
  if (typeof raw !== 'string') return null
  let url = raw.trim().replace(PLACEHOLDER, '{$1}').replace(/\/+$/, '')
  for (const suffix of ['/chat/completions', '/messages', '/models']) if (url.endsWith(suffix)) url = url.slice(0, -suffix.length)
  if (/[\s?#"'<>\\]|\.\./.test(url)) return null
  const local = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}(\/|$)/.test(url)
  if (!local && !/^https:\/\/[^/]+/.test(url)) return null
  // 宛先の名前そのものが穴のもの（https://{HOST}/…）は、よい。それ以外の形は、試しに穴を埋めて URL として読めるか
  try {
    const probe = new URL(url.replace(/\{[A-Z0-9_]+\}/g, 'x'))
    if (probe.username || probe.password) return null
  } catch {
    return null
  }
  return url
}

/** 説明のページ：https で、空白や引用符の無いものだけ */
const cleanDoc = (doc) => (typeof doc === 'string' && doc.startsWith('https://') && doc.length <= 300 && !/[\s"'<>\\]/.test(doc) ? doc : undefined)

const perToken =(usdPerMillion) => (typeof usdPerMillion === 'number' && usdPerMillion >= 0 && usdPerMillion < 10000 ? usdPerMillion : undefined)

/** モデルの1行：[id, 名前, 入力の単価, 出力の単価, キャッシュ読みの単価, 文脈の長さ, 出力の上限, 画像を受け取れるか]（単価は 100 万トークンあたりの米ドル） */
function modelRow(m) {
  if (typeof m?.id !== 'string' || !m.id || m.id.length > 200) return null
  const cost = m.cost ?? {}
  return [
    m.id,
    typeof m.name === 'string' && m.name !== m.id ? m.name : 0,
    perToken(cost.input) ?? null,
    perToken(cost.output) ?? null,
    perToken(cost.cache_read) ?? null,
    Number.isFinite(m.limit?.context) ? m.limit.context : null,
    Number.isFinite(m.limit?.output) ? m.limit.output : null,
    Array.isArray(m.modalities?.input) && m.modalities.input.includes('image') ? 1 : 0,
  ]
}

export function build(api, verified) {
  const providers = []
  const models = {}
  const taken = new Set()
  for (const v of verified) {
    const from = api[v.catalog ?? v.id]
    const doc = v.doc ?? cleanDoc(from?.doc)
    providers.push({ id: v.id, label: v.label, baseUrl: v.baseUrl, format: v.format, auth: v.auth, ...(v.keys ? { keys: v.keys } : {}), ...(doc ? { doc } : {}), ...(v.verified === false ? {} : { verified: true }) })
    // 確かめ済みのものは、元データの部品の形に関わらず、モデルと単価を使う（同じサービスの同じモデルの名前）
    const rows = Object.values(from?.models ?? {})
      .map(modelRow)
      .filter(Boolean)
    if (rows.length) models[v.id] = rows
    taken.add(v.id)
    if (v.catalog) taken.add(v.catalog)
  }
  for (const [rawId, p] of Object.entries(api).sort(([a], [b]) => a.localeCompare(b))) {
    const id = rawId.toLowerCase().replace(/[^a-z0-9-]/g, '-')
    if (!ID.test(id) || BUILTIN.has(id) || EXCLUDE.has(id) || taken.has(id)) continue
    const kind = formatOf(p.npm)
    const baseUrl = cleanUrl(p.api)
    if (!kind || !baseUrl) continue
    const rows = Object.values(p.models ?? {})
      .map(modelRow)
      .filter(Boolean)
    if (rows.length) models[id] = rows
    taken.add(id)
    const label = typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 60) : id
    const doc = cleanDoc(p.doc)
    providers.push({ id, label, baseUrl, ...kind, ...(doc ? { doc } : {}) })
  }
  return { providers, models }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const from = process.argv[2]
  const api = from ? JSON.parse(readFileSync(from, 'utf8')) : await (await fetch(SOURCE)).json()
  const verified = JSON.parse(readFileSync(join(root, 'providers', 'presets.verified.json'), 'utf8'))
  const { providers, models } = build(api, verified)
  const head = { source: SOURCE, license: LICENSE, generated: new Date().toISOString().slice(0, 10) }
  writeFileSync(join(root, 'providers', 'presets.json'), JSON.stringify({ ...head, providers }, null, 1) + '\n')
  writeFileSync(join(root, 'providers', 'preset-models.json'), JSON.stringify({ ...head, models }) + '\n')
  console.log(`一覧：${providers.length} 社（確かめ済み ${verified.length}）、モデル：${Object.values(models).reduce((n, m) => n + m.length, 0)}`)
}
