import type { AgentPlatform, CorePlatform, IntegrateOutcome, OwnMcp, RereadOutcome, RevertOutcome, StorageAdapter, WorkspaceInfo } from '../app/platform'
import type { Conversation, KeyReadiness } from '../app/types'
import { BUNDLED_CATALOG } from '../catalog'
import type { AgentCommandResult, AgentRunResult, FileExcerpt, IntegrationBuild, IntegrationCheck } from '../engine'
import { createProvider } from '../providers'
import type { FetchLike } from '../providers/http'
import type { Bridge } from './channel'

// サーバー版での、エンジンと Rust の橋渡し。
// やり取りは、JSON の文字列だけ（エンジンは、Rust に組み込んだ JS エンジンの中にいて、Rust が渡した2つの関数しか、外への出口を持たない）。
// - エンジン → Rust：頼みごと（call）、取り消し（cancel）、タイマー、エンジンが出したイベント、準備ができた合図
// - Rust → エンジン：頼みごとの結果と途中経過、タイマーの時間切れ、つないできた画面からのコマンド、知らせ（キーや登録が変わった）
// 頼める操作は、Rust 側の窓口（crates/core/src/host.rs）にあるものだけ。キーを読む操作は、無い。

export { createBridge, type Bridge, type Incoming, type Outgoing } from './channel'

const abortError = (): Error => {
  const err = new Error('Aborted')
  err.name = 'AbortError'
  return err
}

type RelayEvent = { event: 'head'; data: { status: number } } | { event: 'chunk'; data: { text: string } } | { event: 'end' }

/**
 * fetch と同じ形で使える、Rust 側の中継への出口。
 * 要求（宛先・ヘッダー・本文）を Rust に渡し、応答を受け取る。Rust 側は、接続先ごとの決まった宛先だけを許し、認証のヘッダーを自分で付ける。
 * 返すのは、Response のうち、各社向けのコードが使う部分だけ（status・ok・text・json・body の読み取り）。
 */
export function bridgeFetch(bridge: Bridge, providerId: string): FetchLike {
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined
      if (signal?.aborted) return reject(abortError())
      const requestId = crypto.randomUUID()
      const encoder = new TextEncoder()
      /** 届いたけれど、まだ読まれていない断片と、読み取りを待っている相手 */
      const chunks: Uint8Array[] = []
      let waiting: { resolve(r: { done: boolean; value?: Uint8Array }): void; reject(err: unknown): void } | undefined
      let ended = false
      let failure: unknown
      let settled = false

      const wake = (): void => {
        if (!waiting) return
        const w = waiting
        if (chunks.length > 0) {
          waiting = undefined
          w.resolve({ done: false, value: chunks.shift() })
        } else if (failure !== undefined) {
          waiting = undefined
          w.reject(failure)
        } else if (ended) {
          waiting = undefined
          w.resolve({ done: true })
        }
      }
      const fail = (err: unknown): void => {
        if (!settled) {
          settled = true
          reject(err)
        } else if (!ended && failure === undefined) {
          failure = err
          wake()
        }
      }
      const read = (): Promise<{ done: boolean; value?: Uint8Array }> =>
        new Promise((res, rej) => {
          waiting = { resolve: res, reject: rej }
          wake()
        })
      const text = async (): Promise<string> => {
        const decoder = new TextDecoder()
        let out = ''
        for (;;) {
          const { done, value } = await read()
          if (done) break
          out += decoder.decode(value, { stream: true })
        }
        return out + decoder.decode()
      }
      const response = (status: number): Response =>
        ({
          status,
          ok: status >= 200 && status < 300,
          headers: { get: () => null },
          body: { getReader: () => ({ read, releaseLock: () => undefined, cancel: async () => undefined }) },
          text,
          json: async () => JSON.parse(await text()) as unknown,
        }) as unknown as Response

      const onAbort = (): void => {
        // 停止したら、Rust 側の通信も切る
        void bridge.call('relay_cancel', { requestId }).catch(() => undefined)
        fail(abortError())
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      const onStream = (data: unknown): void => {
        const message = data as RelayEvent
        if (message.event === 'head') {
          settled = true
          resolve(response(message.data.status))
        } else if (ended || failure !== undefined) {
          return
        } else if (message.event === 'chunk') {
          chunks.push(encoder.encode(message.data.text))
          wake()
        } else {
          ended = true
          wake()
        }
      }

      bridge
        .call('relay_fetch', {
          request: {
            provider: providerId,
            method: init?.method ?? 'GET',
            url,
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: typeof init?.body === 'string' ? init.body : null,
          },
          requestId,
        }, onStream)
        .then(
          () => {
            // 応答の終わりの合図が届かなかったときに、読み取りが待ち続けないようにする
            ended = true
            wake()
          },
          (err) => fail(signal?.aborted ? abortError() : new Error(String(err instanceof Error ? err.message : err))),
        )
        .finally(() => signal?.removeEventListener('abort', onAbort))
    })
}

/** Rust 側が、エージェントの出力の最後に流す合図（結果より先に届く。ここでは、読み飛ばすだけ） */
const AGENT_END = '\u001emaic-end'

/** コアが動くのに必要なものを、橋を通して、Rust の窓口に頼む形で用意する */
export function bridgePlatform(bridge: Bridge): CorePlatform {
  const storage: StorageAdapter = {
    load: () => bridge.call<{ conversations: Conversation[]; settings: unknown }>('storage_load'),
    saveConversation: (conversation) => bridge.call('storage_save_conversation', { conversation }),
    deleteConversation: (id) => bridge.call('storage_delete_conversation', { id }),
    saveSettings: (settings) => bridge.call('storage_save_settings', { settings }),
    loadBlob: (name) => bridge.call('storage_load_blob', { name }),
    saveBlob: (name, value) => bridge.call('storage_save_blob', { name, value }),
  }
  const agents: AgentPlatform = {
    registered: () =>
      bridge.call<{ kind: string; version: string; isolated: boolean; keyBilled?: boolean }[]>('agent_list').then((list) => list.map(({ kind, version, isolated, keyBilled }) => ({ kind, version, isolated, keyBilled: keyBilled === true }))) as ReturnType<
        AgentPlatform['registered']
      >,
    onChanged: (listener) => bridge.onNotify('agents', listener),
    run: (convId, job, onLine) =>
      bridge.call<AgentRunResult>('agent_run', { convId, request: job }, (line) => {
        if (typeof line === 'string' && line !== AGENT_END) onLine(line)
      }),
    stop: (runId) => void bridge.call('agent_stop', { runId }).catch(() => undefined),
    integrate: (convId, runId, taskIds) => bridge.call<IntegrateOutcome>('agent_integrate', { convId, runId, taskIds }),
    revertIntegration: (convId, runId, before, after) => bridge.call<RevertOutcome>('agent_revert_integration', { convId, runId, before, after }),
    cleanup: (convId, runId, deleteBranches) => bridge.call('agent_cleanup', { convId, runId, deleteBranches }),
    cleanupTask: (convId, runId, taskId, deleteBranch) => bridge.call('agent_cleanup_task', { convId, runId, taskId, deleteBranch }),
    view: (runId, taskId, what) => bridge.call<string>('agent_view', { runId, taskId, what }),
    readImage: (runId, taskId, path) => bridge.call<{ base64: string; mime: string }>('agent_read_image', { runId, taskId, path }),
    approveSecrets: (convId, runId, taskId) => bridge.call<string[]>('agent_secrets_approve', { convId, runId, taskId }),
    retest: (convId, runId, taskId) => bridge.call<AgentCommandResult | null>('agent_retest', { convId, runId, taskId }),
    reread: (convId, runId, taskId) => bridge.call<RereadOutcome>('agent_reread', { convId, runId, taskId }),
    stopTask: (runId, taskId) => bridge.call<boolean>('agent_stop_task', { runId, taskId }),
    inject: (runId, taskId, text) => bridge.call<void>('agent_inject', { runId, taskId, text }),
    integration: {
      build: (convId, runId, taskIds, files) => bridge.call<IntegrationBuild>('agent_integration_build', { convId, runId, taskIds, files }),
      check: (convId, runId) => bridge.call<IntegrationCheck>('agent_integration_check', { convId, runId }),
      prepareFix: (convId, runId, fixId, taskId) => bridge.call<string[]>('agent_integration_prepare_fix', { convId, runId, fixId, taskId }),
      mergeFix: (convId, runId, fixId) => bridge.call<string[]>('agent_integration_merge_fix', { convId, runId, fixId }),
      writeNote: (convId, runId, text) => bridge.call<void>('agent_integration_note', { convId, runId, text }),
    },
  }
  return {
    provider: (id) => createProvider(id, (providerId) => bridgeFetch(bridge, providerId)),
    storage,
    keyReadiness: () => bridge.call<KeyReadiness>('key_readiness'),
    onKeysChanged: (listener) => bridge.onNotify('keys', listener),
    attachments: { load: (convId, id) => bridge.call<string>('attach_load', { convId, id }) },
    workspace: (convId) => bridge.call<WorkspaceInfo | null>('workspace_get', { convId }),
    workspaceFiles: (convId) => bridge.call<string[]>('workspace_files', { convId }),
    workspaceExcerpts: (convId) => bridge.call<FileExcerpt[]>('workspace_excerpts', { convId }),
    ownMcp: (convId) => bridge.call<OwnMcp>('own_mcp', { convId }),
    agents,
    catalog: { bundled: BUNDLED_CATALOG },
  }
}
