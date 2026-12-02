import { createMockProvider, estimateTokens, type ChatRequest, type MockReply, type Provider } from '../engine'

// 開発用のモック。`npm run dev` のときだけ選べる（本番ビルドには入らない）。
// 通信は一切せず、受け取った履歴の形が分かる返事を返す。

const PROMPT_PRICE = 0.000001
const COMPLETION_PRICE = 0.000002

/** 指示書にこの印があるタスクは、モックのマネージャーが1回だけ差し戻す */
const REJECT_ONCE = '【モック：1回差し戻す】'
const FIXED = '（差し戻しを受けて修正済み）'
/** 依頼文に「確認不能」と書くと、t1 にこの印が付き、モックのマネージャーが読めない確認結果を返す */
const UNREADABLE = '【モック：確認結果を読めなくする】'

export function devMockReply(req: ChatRequest): MockReply {
  const system = req.messages.find((m) => m.role === 'system')?.content ?? ''
  const last = req.messages[req.messages.length - 1]?.content ?? ''

  // マネージャー型：計画
  if (system.includes('{"tasks":[')) {
    const workers = [...system.matchAll(/^- 「(.+?)」 /gm)].map((m) => m[1])
    const pick = (i: number): string => workers[i % workers.length]
    return priced(
      req,
      JSON.stringify(
        {
          tasks: [
            {
              id: 't1',
              seat: pick(0),
              instruction: `依頼の要点を3つに整理する。${last.includes('確認不能') ? UNREADABLE : ''}`,
              doneCriteria: ['要点が、ちょうど3つある', '1つずつ、1文で書いてある', '依頼に無いことを、足していない'],
              dependsOn: [],
            },
            {
              id: 't2',
              seat: pick(1),
              instruction: `参考になる例を2つ挙げる。${REJECT_ONCE}`,
              doneCriteria: ['例が、2つある', 'どちらも、具体的な場面が書いてある', '依頼の話題と、合っている'],
              dependsOn: [],
            },
            {
              id: 't3',
              seat: pick(0),
              instruction: 't1 の要点と t2 の例を使って、回答の本文を書く。',
              doneCriteria: ['t1 の要点に、3つとも触れている', 't2 の例を、2つとも使っている', '結論が、最後に書いてある'],
              dependsOn: ['t1', 't2'],
            },
          ],
        },
        null,
        2,
      ),
    )
  }
  // マネージャー型：別の会社のレビュー（エージェントの差分の見直し）
  if (system.includes('"findings"')) {
    return priced(
      req,
      JSON.stringify({ findings: [{ file: 'src/t1.ts', note: '（モック）入力が空のときの扱いを、テストに足すとよい。' }], summary: '（モック）大きな問題は見当たりません。' }),
    )
  }
  // マネージャー型：確認
  if (system.includes('"criteria"')) {
    const brief = req.messages.find((m) => m.role === 'user')?.content ?? ''
    if (brief.includes(UNREADABLE) && !brief.includes(FIXED)) return priced(req, '（モック）たぶん大丈夫だと思います。')
    const reject = last.includes(REJECT_ONCE) && !last.includes(FIXED)
    return priced(
      req,
      JSON.stringify(
        reject
          ? {
              criteria: [
                { index: 1, met: true, evidence: '（モック）例が2つある。' },
                { index: 2, met: false, evidence: '（モック）2つ目の例に、具体的な場面が書かれていない。' },
                { index: 3, met: true, evidence: '（モック）依頼の話題と合っている。' },
              ],
              issues: [{ severity: 'minor', note: '（モック）例の順番を、分かりやすい順に並べ替えるとよい。' }],
              summary: '（モック）例が具体的でない。具体例に直すこと。',
            }
          : { criteria: [1, 2, 3].map((index) => ({ index, met: true, evidence: '（モック）成果物の中で確かめた。' })), issues: [], summary: '（モック）完成の条件を満たしている。' },
      ),
    )
  }
  // マネージャー型：作業者
  if (system.includes('あなたは作業者')) {
    const name = /あなたは作業者「(.+?)」/.exec(system)?.[1] ?? '作業者'
    const first = req.messages.find((m) => m.role === 'user')?.content ?? ''
    const fixed = last.startsWith('# 差し戻し') ? `\n${FIXED}` : ''
    const done = priced(req, `（モック成果物）${name} が作業しました。${fixed}\n受け取った内容：\n${first.slice(0, 300)}`)
    return req.webSearch ? withMockSearch(done) : done
  }
  // マネージャー型：最終報告
  if (system.includes('最終報告を書いてください')) {
    return priced(req, `（モック最終報告）全タスクの成果物をまとめました。\n受け取った内容の先頭：\n${last.slice(0, 300)}`)
  }

  const name = /あなたの表示名は「(.+?)」/.exec(system)?.[1] ?? 'モック'
  const turns = req.messages.filter((m) => m.role !== 'system').length
  const attached = req.messages.flatMap((m) => m.attachments ?? []).map((a) => a.name)
  const note = attached.length > 0 ? `\n受け取った添付：${attached.join('、')}` : ''
  const reply = priced(req, `（モック応答）${name} です。${turns}件のメッセージを受け取りました。${note}\n直前の入力：\n${last.slice(0, 200)}`)
  // Web 検索を頼まれたら、出典の見え方を確かめられるように、例の出典を返す
  return req.webSearch ? withMockSearch(reply) : reply
}

function withMockSearch(reply: MockReply): MockReply {
  return {
    ...reply,
    text: `${reply.text}\n（モック）Web 検索を1回行いました。`,
    sources: [
      { url: 'https://example.com/mock-search-result', title: '（モック）検索で見つけたページ' },
      { url: 'https://example.org/another-result', title: '（モック）もう1つのページ' },
    ],
    searchCount: 1,
    // 「検索の候補」の見え方を確かめるための見本（本物は、Google が返す HTML と CSS）
    searchSuggestions:
      '<style>.chips{display:flex;gap:8px;font-family:sans-serif;font-size:14px;padding:8px 0}.chip{border:1px solid #888;border-radius:16px;padding:6px 12px;text-decoration:none;color:inherit}@media(prefers-color-scheme:dark){.chip{color:#eee;border-color:#aaa}}</style><div class="chips"><a class="chip" href="https://www.google.com/search?q=mock+search">（モック）検索の候補</a><a class="chip" href="https://example.com/not-google">（モック）Google でない宛先</a></div><script>document.title="script ran"</script>',
  }
}

export function priced(req: ChatRequest, text: string): MockReply {
  const promptTokens = req.messages.reduce((n, m) => n + estimateTokens(m.content), 0)
  const completionTokens = estimateTokens(text)
  return {
    text,
    promptTokens,
    completionTokens,
    costUsd: promptTokens * PROMPT_PRICE + completionTokens * COMPLETION_PRICE,
  }
}

export function createDevMockProvider(): Provider {
  return createMockProvider({
    id: 'mock',
    delayMs: 25,
    chunkSize: 6,
    models: [
      { id: 'mock/alpha', name: 'Mock Alpha', contextLength: 8000, promptPrice: PROMPT_PRICE, completionPrice: COMPLETION_PRICE },
      { id: 'mock/beta', name: 'Mock Beta', contextLength: 2000, promptPrice: PROMPT_PRICE, completionPrice: COMPLETION_PRICE },
      // 開発用のカタログ（src/platform/devCatalog.ts）で、gamma は alpha の後継、delta は beta の後継としてある。
      // delta は料金が3倍なので、切り替えに確認が要る例になる
      { id: 'mock/gamma', name: 'Mock Gamma', contextLength: 16000, promptPrice: PROMPT_PRICE, completionPrice: COMPLETION_PRICE },
      { id: 'mock/delta', name: 'Mock Delta', contextLength: 4000, promptPrice: PROMPT_PRICE * 3, completionPrice: COMPLETION_PRICE * 3 },
    ],
    respond: devMockReply,
  })
}
