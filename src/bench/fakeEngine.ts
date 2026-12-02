import { createCore } from '../app/core'
import type { AgentPlatform, StorageAdapter, WorkspaceInfo } from '../app/platform'
import type { CoreCommand, CoreEvent } from '../app/protocol'
import { createMockProvider, prompts, type ChatRequest, type MockReply, type Provider } from '../engine'
import { bundledOnlyCatalog, memoryStorage } from '../platform/memory'
import type { BenchModelRef, BenchPrice } from './config'
import type { AgentVersion, EngineDriver } from './session'

// 疑似のエンジン：本物のサーバー版の代わりに、同じ場所でコアを動かす。API のモデルはモック、エージェントは疑似。
// 外への通信は、しない。本物の API も、本物のエージェントも、呼ばない。
// 使うところ：テストと、キーなしで流れを通して確かめる「予行演習」（--fake）。
// 窓口の形（コマンド・イベント・頼みごと）は、本物（サーバー版の drive）と同じにしてある。

/** 疑似のエンジンの奥にあるもの（エージェントと、作業場所）。本物の git を使うものは、Node の側が作って渡す */
export interface FakeBackend {
  agents: AgentPlatform
  /** 登録してあるエージェント */
  agentList(): AgentVersion[]
  /** 設定にある作業場所 */
  workspaces(): { name: string; git: boolean }[]
  /** 名前で選ぶ。設定に無い名前なら null */
  choose(convId: string, name: string): WorkspaceInfo | null
  /** その会話の作業場所 */
  workspace(convId: string): Promise<WorkspaceInfo | null>
}

/** モックの接続先への、1回の呼び出し */
export interface FakeCall {
  /** plan＝計画／findings＝差分のレビュー／verdict＝確認（合否）／report＝最終報告 */
  kind: 'plan' | 'findings' | 'verdict' | 'report'
  provider: string
  model: string
  request: ChatRequest
  /** その接続先への、何回目の呼び出しか（0 から） */
  index: number
}

export interface FakeEngineOptions {
  backend: FakeBackend
  /** 使う API のモデル（接続先ごとに、モックの接続先を作る） */
  models: BenchModelRef[]
  /** 単価（モックの返事に、費用を付けるのに使う。エンジンの予算の仕組みも、効くように） */
  prices: Record<string, BenchPrice>
  /** モックの返事を差し替える（テスト用）。undefined を返したら、既定の返事 */
  reply?(call: FakeCall): string | MockReply | undefined
  /** モックの返事にかかる時間（ミリ秒） */
  delayMs?: number
  storage?: StorageAdapter
}

export interface FakeEngine extends EngineDriver {
  /** 送られたコマンドの記録（テストで、取り込みのコマンドを送っていないことを確かめる） */
  sent: CoreCommand[]
  /** モックの接続先が受け取った呼び出し */
  calls: FakeCall[]
}

const USER_LABEL = prompts.speakerLabel(prompts.LABEL_USER)
const HOST_LABEL = prompts.speakerLabel(prompts.LABEL_HOST)

const callKind = (req: ChatRequest): FakeCall['kind'] => {
  const system = req.messages.find((m) => m.role === 'system')?.content ?? ''
  if (system.includes('{"tasks":[')) return 'plan'
  if (system.includes('"findings"')) return 'findings'
  if (system.includes('"criteria"')) return 'verdict'
  return 'report'
}

/** 既定の返事：計画は、最初の作業者への作業1つ。レビューは、指摘を1つ。確認は、合格 */
function defaultReply(call: FakeCall): string {
  const { request } = call
  const system = request.messages.find((m) => m.role === 'system')?.content ?? ''
  const brief = request.messages.find((m) => m.role === 'user')?.content ?? ''
  if (call.kind === 'plan') {
    const worker = /^- 「(.+?)」 /m.exec(system)?.[1] ?? ''
    // ユーザーの依頼（話者のラベルと、進行役の一言を除く）を、そのまま指示書にする
    const from = brief.indexOf(USER_LABEL)
    const to = brief.lastIndexOf(HOST_LABEL)
    const asked = (from >= 0 ? brief.slice(from + USER_LABEL.length, to > from ? to : undefined) : brief).trim()
    return JSON.stringify({ tasks: [{ id: 't1', seat: worker, instruction: asked || '依頼のとおりに、実装する。', doneCriteria: ['依頼された変更が、入っている', 'テストがあれば、通る', '依頼に無い変更が、入っていない'], dependsOn: [], attachments: [] }] })
  }
  if (call.kind === 'findings') {
    const file = /^diff --git a\/(\S+)/m.exec(brief)?.[1]
    return JSON.stringify({ findings: file ? [{ file, note: '（疑似のレビュー）入力が空のときの扱いを、テストで確かめるとよい。' }] : [], summary: '（疑似のレビュー）大きな問題は、見当たりません。' })
  }
  if (call.kind === 'verdict') return JSON.stringify({ criteria: [1, 2, 3, 4, 5].map((index) => ({ index, met: true, evidence: '（疑似の確認）差分で確かめた。' })), issues: [], summary: '（疑似の確認）完成の条件を満たしている。' })
  return '（疑似の最終報告）作業は、終わりました。'
}

const tokensOfText = (text: string): number => Math.max(1, Math.ceil(text.length / 4))

/** 疑似のエンジンを起動する（コアの準備が済むまで待つ） */
export async function createFakeEngine(options: FakeEngineOptions): Promise<FakeEngine> {
  const { backend } = options
  const listeners: ((event: CoreEvent) => void)[] = []
  const closedListeners: ((reason: string) => void)[] = []
  const calls: FakeCall[] = []
  const sent: CoreCommand[] = []
  const providerIds = [...new Set(options.models.map((m) => m.provider))]
  const providers = new Map<string, Provider>()
  for (const id of providerIds) {
    let index = 0
    providers.set(
      id,
      createMockProvider({
        id,
        delayMs: options.delayMs ?? 1,
        models: options.models
          .filter((m) => m.provider === id)
          .map((m) => {
            const price = options.prices[m.model]
            return { id: m.model, name: `${m.model}（疑似）`, supportsJsonSchema: true, ...(price ? { promptPrice: price.input / 1_000_000, completionPrice: price.output / 1_000_000 } : {}) }
          }),
        respond: (request) => {
          const call: FakeCall = { kind: callKind(request), provider: id, model: request.model, request, index: index++ }
          calls.push(call)
          const raw = options.reply?.(call) ?? defaultReply(call)
          const reply: MockReply = typeof raw === 'string' ? { text: raw } : raw
          const promptTokens = reply.promptTokens ?? request.messages.reduce((sum, m) => sum + tokensOfText(m.content), 0)
          const completionTokens = reply.completionTokens ?? tokensOfText(reply.text)
          const price = options.prices[request.model]
          return { ...reply, promptTokens, completionTokens, ...(reply.costUsd === undefined && price ? { costUsd: (promptTokens * price.input + completionTokens * price.output) / 1_000_000 } : {}) }
        },
      }),
    )
  }
  let closed = false
  const core = createCore(
    {
      provider: (id) => providers.get(id),
      storage: options.storage ?? memoryStorage(),
      // キーは、無い。モックの接続先を「使える」ことにするだけ（キーそのものは、どこにも出ない）
      keyReadiness: async () => ({ locked: false, ready: Object.fromEntries(providerIds.map((id) => [id, true])) }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      agents: backend.agents,
      workspace: (convId) => backend.workspace(convId),
    },
    (event) => {
      if (closed) return
      // 本物と同じく、JSON にできる値だけを通す
      const copy = JSON.parse(JSON.stringify(event)) as CoreEvent
      for (const listener of listeners) listener(copy)
    },
  )
  await core.init()
  return {
    sent,
    calls,
    info: () => ({ name: '疑似のエンジン（本物の API も、本物のエージェントも、呼びません）', version: 'fake' }),
    send(command) {
      if (closed) return
      const copy = JSON.parse(JSON.stringify(command)) as CoreCommand
      sent.push(copy)
      // エンジンの中だけで使うコマンドは、本物と同じく、通さない
      if (copy.type === 'team_sync') return
      core.handle(copy)
    },
    async request<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
      if (closed) throw new Error('engine_closed')
      const convId = typeof args.convId === 'string' ? args.convId : ''
      switch (op) {
        case 'agent_list':
          return backend.agentList() as T
        case 'workspace_list':
          return backend.workspaces() as T
        case 'workspace_choose': {
          // 作業場所は、設定にあるものから、名前で選ぶだけ（本物と同じ）
          const info = typeof args.name === 'string' ? backend.choose(convId, args.name) : null
          if (!info) throw new Error('not_allowed')
          core.handle({ type: 'workspace_sync', convId })
          return { workspace: info, name: args.name } as T
        }
        case 'workspace_get':
          return { workspace: await backend.workspace(convId) } as T
        case 'key_status':
          return { available: false, locked: false, authSupported: false, requireAuth: false, providers: {} } as T
        default:
          // キーを読む・登録する、エージェントを直接動かす、などの頼みごとは、無い
          throw new Error('not_allowed')
      }
    },
    onEvent(listener) {
      listeners.push(listener)
    },
    onClosed(listener) {
      closedListeners.push(listener)
    },
    async close() {
      if (closed) return
      closed = true
      // 動いている実行を、全部止める（動いている疑似エージェントも、止まる）
      for (const conv of core.getState().conversations) core.handle({ type: 'stop', convId: conv.id })
      // 見届けている側に、止まったことを知らせる（本物のエンジンが、終わったときと同じ）
      for (const listener of closedListeners) listener('engine_closed')
    },
  }
}
