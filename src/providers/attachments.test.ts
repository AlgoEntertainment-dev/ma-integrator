import { describe, expect, it } from 'vitest'
import { attachmentBlocker, attachmentProblem } from '../app/selectors'
import { createCore } from '../app/core'
import type { CorePlatform } from '../app/platform'
import type { Conversation, ModelsState } from '../app/types'
import { buildMessages, createMockProvider, estimateMessagesTokens, runSteps, type AttachmentRef, type ChatMessage, type Entry, type Seat, type Step } from '../engine'
import { bundledOnlyCatalog, memoryAttachments, memoryStorage } from '../platform/memory'
import { buildAnthropicChatRequest } from './anthropic'
import { buildGoogleChatRequest } from './google'
import { OPENAI_COMPATIBLE } from './index'
import { buildOpenAIChatRequest } from './openai'
import { buildCompatibleChatRequest, parseCompatibleModels } from './openaiCompatible'
import { buildOpenRouterChatRequest, parseOpenRouterModels } from './openrouter'

// 添付：接続先ごとの送り方、送れない席の扱い、エンジンでの組み立て（テキストは本文へ、画像と PDF は要求へ）。

const IMAGE = { name: 'shot.png', kind: 'image' as const, mime: 'image/png', data: 'aW1hZ2U=' }
const PDF = { name: 'paper.pdf', kind: 'pdf' as const, mime: 'application/pdf', data: 'cGRm' }
const messages: ChatMessage[] = [
  { role: 'system', content: '役割' },
  { role: 'user', content: 'これを見て', attachments: [IMAGE, PDF] },
  { role: 'assistant', content: '見ました' },
  { role: 'user', content: '続けて' },
]
const req = { model: 'm', messages, maxTokens: 100 }
const body = (spec: { body?: unknown }): Record<string, unknown> => spec.body as Record<string, unknown>

describe('添付：接続先ごとの送り方（要求の中に、直接入れる）', () => {
  it('OpenAI：input_text・input_image（data: の URL）・input_file（名前つき）', () => {
    const input = body(buildOpenAIChatRequest(req)).input as { role: string; content: unknown }[]
    expect(input[0]).toEqual({
      role: 'user',
      content: [
        { type: 'input_text', text: 'これを見て' },
        { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' },
        { type: 'input_file', filename: 'paper.pdf', file_data: 'data:application/pdf;base64,cGRm' },
      ],
    })
    // 添付の無い発言は、いままでどおり文字列のまま
    expect(input[1]).toEqual({ role: 'assistant', content: '見ました' })
    expect(input[2]).toEqual({ role: 'user', content: '続けて' })
  })

  it('Anthropic：image と document（base64 を、そのまま）。本文は text', () => {
    const sent = body(buildAnthropicChatRequest(req)).messages as { role: string; content: unknown }[]
    expect(sent[0].content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'cGRm' } },
      { type: 'text', text: 'これを見て' },
    ])
    expect(sent[1].content).toBe('見ました')
    expect(body(buildAnthropicChatRequest(req)).system).toEqual([{ type: 'text', text: '役割', cache_control: { type: 'ephemeral' } }])
  })

  it('Google：parts に inlineData（画像も PDF も同じ形）', () => {
    const contents = body(buildGoogleChatRequest(req)).contents as { role: string; parts: unknown[] }[]
    expect(contents[0]).toEqual({
      role: 'user',
      parts: [{ text: 'これを見て' }, { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }, { inlineData: { mimeType: 'application/pdf', data: 'cGRm' } }],
    })
    expect(contents[1]).toEqual({ role: 'model', parts: [{ text: '見ました' }] })
  })

  it('OpenRouter と「OpenAI 互換」：text・image_url（data: の URL）・file', () => {
    const sent = body(buildOpenRouterChatRequest(req)).messages as { role: string; content: unknown }[]
    expect(sent[0]).toEqual({ role: 'system', content: '役割' })
    expect(sent[1].content).toEqual([
      { type: 'text', text: 'これを見て' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } },
      { type: 'file', file: { filename: 'paper.pdf', file_data: 'data:application/pdf;base64,cGRm' } },
    ])
    const deepseek = body(buildCompatibleChatRequest(OPENAI_COMPATIBLE.find((d) => d.id === 'deepseek')!, { ...req, messages: [{ role: 'user', content: '見て', attachments: [IMAGE] }] }))
    expect((deepseek.messages as { content: unknown }[])[0].content).toEqual([{ type: 'text', text: '見て' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } }])
  })

  it('要求に、認証のヘッダーは入らない（添付があっても同じ）', () => {
    for (const spec of [buildOpenAIChatRequest(req), buildAnthropicChatRequest(req), buildGoogleChatRequest(req), buildOpenRouterChatRequest(req)]) {
      expect(Object.keys(spec.headers).map((h) => h.toLowerCase()).filter((h) => /auth|api-key|cookie/.test(h))).toEqual([])
    }
  })
})

describe('添付：その席に送れるか', () => {
  const ready = (list: ModelsState['list']): ModelsState => ({ status: 'ready', list })
  const png = { kind: 'image' as const, mime: 'image/png' }
  const gif = { kind: 'image' as const, mime: 'image/gif' }
  const webp = { kind: 'image' as const, mime: 'image/webp' }
  const pdf = { kind: 'pdf' as const, mime: 'application/pdf' }
  const text = { kind: 'text' as const, mime: 'text/plain' }
  const seat = (providerId: string, modelId = 'm') => ({ providerId, modelId })

  it('テキストのファイルは、本文に貼り付けて送るので、どの席にも送れる', () => {
    for (const p of ['openai', 'anthropic', 'google', 'openrouter', 'deepseek', 'xai', 'no-such']) expect(attachmentProblem(seat(p), text, {})).toBeNull()
  })

  it('画像：接続先が受け取れる形式だけ。モデルが受け取れないと分かっていれば、送れない', () => {
    expect(attachmentProblem(seat('openai'), png, {})).toBeNull()
    expect(attachmentProblem(seat('anthropic'), gif, {})).toBeNull()
    // Google は gif を、xAI は webp と gif を受け取れない
    expect(attachmentProblem(seat('google'), gif, {})).toBe('type')
    expect(attachmentProblem(seat('xai'), webp, {})).toBe('type')
    expect(attachmentProblem(seat('xai'), png, {})).toBeNull()
    const models = { anthropic: ready([{ id: 'text-only', name: 'T', supportsImages: false }, { id: 'vision', name: 'V', supportsImages: true }]) }
    expect(attachmentProblem(seat('anthropic', 'text-only'), png, models)).toBe('model')
    expect(attachmentProblem(seat('anthropic', 'vision'), png, models)).toBeNull()
    expect(attachmentProblem(seat('no-such'), png, {})).toBe('provider')
  })

  it('PDF：要求に直接入れられる接続先だけ（xAI と DeepSeek は不可）。OpenRouter は、受け取れると分かっているモデルだけ', () => {
    expect(attachmentProblem(seat('openai'), pdf, {})).toBeNull()
    expect(attachmentProblem(seat('google'), pdf, {})).toBeNull()
    expect(attachmentProblem(seat('xai'), pdf, {})).toBe('provider')
    expect(attachmentProblem(seat('deepseek'), pdf, {})).toBe('provider')
    const models = { openrouter: ready([{ id: 'a/with-file', name: 'A', supportsPdf: true }, { id: 'a/no-file', name: 'B', supportsPdf: false }, { id: 'a/unknown', name: 'C' }]) }
    expect(attachmentProblem(seat('openrouter', 'a/with-file'), pdf, models)).toBeNull()
    expect(attachmentProblem(seat('openrouter', 'a/no-file'), pdf, models)).toBe('model')
    expect(attachmentProblem(seat('openrouter', 'a/unknown'), pdf, models)).toBe('model')
  })

  it('モデル一覧から、画像・PDF を受け取れるかを読む（OpenRouter の input_modalities、DeepSeek の input_modalities）', () => {
    const list = parseOpenRouterModels({ data: [{ id: 'a/vision', architecture: { input_modalities: ['text', 'image', 'file'] } }, { id: 'a/text', architecture: { input_modalities: ['text'] } }, { id: 'a/unknown' }] })
    expect(list.map((m) => [m.supportsImages, m.supportsPdf])).toEqual([[true, true], [false, false], [undefined, undefined]])
    const deepseek = parseCompatibleModels(OPENAI_COMPATIBLE.find((d) => d.id === 'deepseek')!, { data: [{ id: 'deepseek-flash', input_modalities: ['text', 'image'] }, { id: 'deepseek-v4-pro', input_modalities: ['text'] }] })
    expect(deepseek.map((m) => m.supportsImages)).toEqual([true, false])
  })

  it('送る前に、送れない席と、そのファイルを挙げる', () => {
    const conv = { seats: [{ id: 'a', name: '席A', providerId: 'openai', modelId: 'm' }, { id: 'b', name: '席B', providerId: 'xai', modelId: 'g' }] } as unknown as Conversation
    const refs: AttachmentRef[] = [{ id: '1', name: 'memo.txt', kind: 'text', mime: 'text/plain', size: 10 }, { id: '2', name: 'paper.pdf', kind: 'pdf', mime: 'application/pdf', size: 10 }]
    expect(attachmentBlocker(conv, refs, {})).toMatchObject({ seat: { name: '席B' }, ref: { name: 'paper.pdf' }, problem: 'provider' })
    expect(attachmentBlocker(conv, refs.slice(0, 1), {})).toBeNull()
  })
})

describe('添付：エンジンでの組み立て', () => {
  const seat: Seat = { id: 's1', name: '席A', providerId: 'mock', modelId: 'mock/model' }
  const step: Step = { id: 'answer', seatIds: ['s1'], order: 'sequential', context: { type: 'transcript', view: 'all' }, kind: 'message' }
  const refs: AttachmentRef[] = [
    { id: 't', name: 'notes.md', kind: 'text', mime: 'text/plain', size: 30 },
    { id: 'i', name: 'shot.png', kind: 'image', mime: 'image/png', size: 2000 },
    { id: 'p', name: 'paper.pdf', kind: 'pdf', mime: 'application/pdf', size: 800_000 },
  ]
  const user: Entry = { id: 'u', runId: 'r', seatId: null, speakerName: 'ユーザー', kind: 'message', status: 'done', content: 'これを読んで', createdAt: 0, attachments: refs }
  const data: Record<string, string> = { t: '# メモ\n本文', i: 'aW1hZ2U=', p: 'cGRm' }
  const run = async (over: Partial<Parameters<typeof runSteps>[1]> = {}) => {
    const provider = createMockProvider({ respond: () => '読みました' })
    await runSteps([step], { runId: 'r', seats: [seat], transcript: [user], resolveProvider: () => provider, budgetUsd: 1, loadAttachment: async (ref) => data[ref.id], ...over })
    return provider.requests[0].messages
  }

  it('テキストのファイルは本文に貼り付け、画像と PDF は、接続先に渡す添付にする', async () => {
    const sent = await run()
    const last = sent.at(-1)!
    expect(last.role).toBe('user')
    expect(last.content).toContain('これを読んで')
    expect(last.content).toContain('添付ファイル「notes.md」の中身：\n```\n# メモ\n本文\n```')
    expect(last.attachments).toEqual([
      { name: 'shot.png', kind: 'image', mime: 'image/png', data: 'aW1hZ2U=' },
      { name: 'paper.pdf', kind: 'pdf', mime: 'application/pdf', data: 'cGRm' },
    ])
    // 中身を読む前の控えは、接続先には渡さない
    expect(sent.every((m) => m.attachmentRefs === undefined)).toBe(true)
  })

  it('その席に送れない添付は省き、省いたことを本文に書く。読めなかった添付も同じ', async () => {
    const sent = await run({ acceptsAttachment: (_seat, ref) => ref.kind !== 'pdf' })
    expect(sent.at(-1)!.attachments?.map((a) => a.name)).toEqual(['shot.png'])
    expect(sent.at(-1)!.content).toContain('添付「paper.pdf」は、この席のモデルでは受け取れないため、送っていません')
    const broken = await run({
      loadAttachment: async (ref) => {
        if (ref.id === 'i') throw new Error('gone')
        return data[ref.id]
      },
    })
    expect(broken.at(-1)!.attachments?.map((a) => a.name)).toEqual(['paper.pdf'])
    expect(broken.at(-1)!.content).toContain('添付「shot.png」は、読み込めなかったため、送っていません')
  })

  it('続けて送ったユーザーの発言を1つにまとめるときも、添付は落とさない。見積もりにも入れる', () => {
    const second: Entry = { ...user, id: 'u2', content: 'もう1つ', attachments: [refs[1]] }
    const built = buildMessages({ seat, transcript: [user, second], view: 'all' })
    expect(built).toHaveLength(2)
    expect(built[1].attachmentRefs?.map((a) => a.id)).toEqual(['t', 'i', 'p', 'i'])
    const plain = buildMessages({ seat, transcript: [{ ...user, attachments: undefined }], view: 'all' })
    // 画像は1枚あたりの定額、PDF は大きさに応じて、見積もりに足される
    expect(estimateMessagesTokens(buildMessages({ seat, transcript: [user], view: 'all' })) - estimateMessagesTokens(plain)).toBeGreaterThan(1500 + 2000)
  })
})

describe('添付と作業場所：コアでの扱い', () => {
  async function rig(workspace?: { path: string; git: boolean } | null) {
    const mock = createMockProvider({ respond: () => '読みました' })
    const attachments = memoryAttachments()
    let current = workspace ?? null
    const platform: CorePlatform = {
      provider: (id) => (id === 'mock' ? mock : undefined),
      storage: memoryStorage(),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      attachments,
      workspace: async () => current,
    }
    const core = createCore(platform, () => undefined)
    await core.init()
    const conv = (): Conversation => core.getState().conversations[0]
    core.handle({ type: 'seat_update', convId: conv().id, seatId: conv().seats[0].id, patch: { providerId: 'mock', modelId: 'mock/model' } })
    const wait = async (check: () => boolean): Promise<void> => {
      for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 5))
      if (!check()) throw new Error('timed out')
    }
    return { core, mock, attachments, conv, wait, setWorkspace: (w: typeof current) => (current = w) }
  }

  it('送信に付けた添付の控えは、ユーザーの発言に残り、中身は送るときに読まれる', async () => {
    const r = await rig()
    const ref = r.attachments.save(r.conv().id, { name: 'notes.md', kind: 'text', mime: 'text/plain', size: 9 }, 'メモの中身')
    r.core.handle({ type: 'send', convId: r.conv().id, text: '', attachments: [{ ...ref, evil: 'x' } as AttachmentRef, { id: 1 } as unknown as AttachmentRef] })
    await r.wait(() => r.conv().runs[0]?.status === 'completed')
    const user = r.conv().entries[0]
    // 本文が空でも、添付だけで送れる。控えは、決まった項目だけ
    expect(user.content).toBe('（添付ファイルを見てください）')
    expect(user.attachments).toEqual([{ id: ref.id, name: 'notes.md', kind: 'text', mime: 'text/plain', size: 9 }])
    expect(r.mock.requests[0].messages.at(-1)!.content).toContain('メモの中身')
    // 保存される会話には、添付の中身は入らない
    expect(JSON.stringify(r.conv())).not.toContain('メモの中身')
  })

  it('作業場所は、コアからは変えられない。画面で選んだあと、読み直すだけ', async () => {
    const r = await rig()
    expect(r.conv().workspace).toBeUndefined()
    r.setWorkspace({ path: 'C:\\work\\project', git: true })
    r.core.handle({ type: 'workspace_sync', convId: r.conv().id })
    await r.wait(() => r.conv().workspace !== undefined)
    expect(r.conv().workspace).toEqual({ path: 'C:\\work\\project', git: true })
    // 命令に場所を書いても、使われない（場所は、PC の画面のダイアログで決めたものだけ）
    r.core.handle({ type: 'workspace_sync', convId: r.conv().id, path: 'C:\\Windows' } as never)
    await new Promise((res) => setTimeout(res, 20))
    expect(r.conv().workspace?.path).toBe('C:\\work\\project')
    r.setWorkspace(null)
    r.core.handle({ type: 'workspace_sync', convId: r.conv().id })
    await r.wait(() => r.conv().workspace === undefined)
  })
})
