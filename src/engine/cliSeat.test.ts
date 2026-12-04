import { describe, expect, it } from 'vitest'
import { reviewerChoices } from '../catalog'
import { cliKindOf, cliModelOf, cliPrompt, createCliSeatProvider, isGoogleCliSeat, isManualCliSeat, LOGIN_AT_CALL_CLI_SEAT_KINDS, modelChoicesOf, OPT_IN_CLI_SEAT_KINDS, readCliOutcome, type CliChatInput, type CliChatOutcome, type CliSeatHost } from './cliSeat'
import { canPlayCheck } from './manager'
import { vendorOfSeat, WORKER_AGENT_KINDS, isSeatOnlyAgentKind } from './agents'
import { RunContext } from './runner'
import type { Seat } from './types'
import { seat as makeSeat, userEntry } from './testUtil'

const lines = (events: unknown[]): string[] => events.map((e) => JSON.stringify(e))
const ok = (events: unknown[]): CliChatOutcome => ({ lines: lines(events), exitCode: 0, timedOut: false, stopped: false, stderr: '' })

function fakeHost(outcome: (input: CliChatInput) => CliChatOutcome): CliSeatHost & { inputs: CliChatInput[]; stopped: string[] } {
  const inputs: CliChatInput[] = []
  const stopped: string[] = []
  return {
    inputs,
    stopped,
    chat: (input) => {
      inputs.push(input)
      return Promise.resolve(outcome(input))
    },
    stop: (id) => {
      stopped.push(id)
      return Promise.resolve()
    },
    status: () =>
      Promise.resolve([
        { kind: 'claude', loggedIn: true, method: 'subscription' },
        { kind: 'codex', loggedIn: false, method: null },
        { kind: 'antigravity', loggedIn: true, method: 'key' },
      ]),
  }
}

describe('契約で動く席（CLI の席）', () => {
  it('0.8.48：モデルの候補は、CLI の公式の一覧のコマンドで取れたもの（そのアカウントで使えるもの）を出す。取れなければ固定の候補', async () => {
    expect(modelChoicesOf({ models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }] }, ['old'])).toEqual([{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }])
    expect(modelChoicesOf({ models: [] }, ['opus'])).toEqual([{ id: 'opus', name: 'opus' }])
    expect(modelChoicesOf(undefined, undefined)).toEqual([])
    const host = fakeHost(() => ok([{ type: 'result', status: 'success', response: 'はい' }]))
    host.status = async () => [
      { kind: 'claude', loggedIn: true, method: 'subscription' },
      { kind: 'codex', loggedIn: true, method: 'subscription', models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }, { id: 'gpt-6-luna', name: 'GPT-6-Luna' }] },
      { kind: 'antigravity', loggedIn: true, method: null, models: [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }] },
      { kind: 'copilot', loggedIn: null, method: null },
    ]
    const list = await createCliSeatProvider({ host, newId: () => 'req-m' }).listModels()
    const ids = list.map((m) => m.id)
    // Claude Code は別名（fable も）。Codex は取れた一覧（表示名つき）。Antigravity も。Copilot は auto
    expect(ids).toEqual(expect.arrayContaining(['claude:opus', 'claude:fable', 'codex', 'codex:gpt-6.2-sol', 'codex:gpt-6-luna', 'antigravity', 'antigravity:gemini-4-neon-high', 'copilot', 'copilot:auto']))
    expect(list.find((m) => m.id === 'codex:gpt-6.2-sol')?.name).toBe('Codex CLI（GPT-6.2-Sol）')
    expect(list.find((m) => m.id === 'antigravity:gemini-4-neon-high')).toMatchObject({ name: 'Antigravity CLI（Gemini 4 Neon (High)）', supportsImages: false, supportsWebSearch: false })
    // 選んだモデルを、そのまま CLI に渡す
    await createCliSeatProvider({ host, newId: () => 'req-m2' }).streamChat({ model: 'codex:gpt-6.2-sol', messages: [{ role: 'user', content: 'hi' }] })
    expect(host.inputs[0]).toMatchObject({ kind: 'codex', model: 'gpt-6.2-sol' })
  })

  it('席のモデルID「種類:モデル」を読む。会社は、使うモデルの会社', () => {
    expect(cliKindOf({ providerId: 'cli', modelId: 'claude:opus' })).toBe('claude')
    expect(cliModelOf({ providerId: 'cli', modelId: 'claude:opus' })).toBe('opus')
    // 0.6.23：Google の CLI も、種類としては読める（席の候補に出すのは、設定でオンにしたときだけ）
    expect(cliKindOf({ providerId: 'cli', modelId: 'antigravity' })).toBe('antigravity')
    // 0.6.26：Grok Build・Muse Code も、種類としては読める（候補に出すのは、設定でオンにしたときだけ）。DeepSeek Harness は席にしない
    expect(cliKindOf({ providerId: 'cli', modelId: 'grok' })).toBe('grok')
    expect(cliKindOf({ providerId: 'cli', modelId: 'deepseek' })).toBeUndefined()
    expect(cliKindOf({ providerId: 'agent', modelId: 'claude' })).toBeUndefined()
    expect(vendorOfSeat({ providerId: 'cli', modelId: 'codex' })).toBe('openai')
    expect(vendorOfSeat({ providerId: 'cli', modelId: 'opencode:deepseek/deepseek-v4-pro' })).toBe('deepseek')
    expect(vendorOfSeat({ providerId: 'cli', modelId: 'cursor:auto' })).toBe('cursor')
  })

  it('0.6.23：Gemini CLI は、設定でオンにしたときだけ、規約の注意つきで候補に出し、呼び出しに印を付ける。オフなら動かさない（0.6.30：Antigravity CLI は、設定なし）', async () => {
    let on = false
    const host = fakeHost(() => ok([{ type: 'result', status: 'success', response: 'はい' }]))
    const base = host.status
    host.status = async () => [...(await base()), { kind: 'gemini', loggedIn: null, method: null }, { kind: 'grok', loggedIn: true, method: 'subscription' }]
    const provider = createCliSeatProvider({ host, newId: () => 'req-g', googleLogin: () => on })
    const offIds = (await provider.listModels()).map((m) => m.id)
    expect(offIds).toContain('antigravity')
    expect(offIds).not.toContain('gemini')
    await expect(provider.streamChat({ model: 'gemini', messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/^cli_google_off\[gemini\]/)
    expect(host.inputs).toHaveLength(0)
    on = true
    const list = await provider.listModels()
    const agy = list.find((m) => m.id === 'antigravity')
    const gemini = list.find((m) => m.id === 'gemini')
    // ログインの状態が分からない（null）ものも出す。Gemini CLI の名前に、いつも規約の注意。agy は「契約で動く」で、画像と Web を使わない
    expect(agy?.name).toBe('Antigravity CLI')
    expect(agy?.name).not.toMatch(/規約違反/)
    expect(gemini?.name).toMatch(/Google のログインで動く・規約違反のおそれ/)
    expect(agy).toMatchObject({ supportsImages: false, supportsWebSearch: false })
    expect(gemini).toMatchObject({ supportsImages: true, supportsWebSearch: true })
    // 0.6.34 から、Grok Build はオンにしなくても出る（Google の設定とは別）
    expect(list.some((m) => m.id === 'grok')).toBe(true)
    await provider.streamChat({ model: 'gemini', messages: [{ role: 'user', content: 'hi' }] })
    expect(host.inputs[0]).toMatchObject({ kind: 'gemini', googleLogin: true })
    // ほかの CLI の呼び出しには、印を付けない
    await provider.streamChat({ model: 'claude', messages: [{ role: 'user', content: 'hi' }] })
    expect(host.inputs[1].googleLogin).toBeUndefined()
    // 0.6.30：Antigravity CLI の呼び出しにも、印を付けない（設定なしで動く）
    await provider.streamChat({ model: 'antigravity', messages: [{ role: 'user', content: 'hi' }] })
    expect(host.inputs[2]).toMatchObject({ kind: 'antigravity' })
    expect(host.inputs[2].googleLogin).toBeUndefined()
    // Google の CLI の席は、動かして確かめる確認には使わない
    expect(canPlayCheck({ ...makeSeat('g'), providerId: 'cli', modelId: 'gemini' })).toBe(false)
    expect(isGoogleCliSeat({ providerId: 'cli', modelId: 'antigravity' })).toBe(true)
    expect(isGoogleCliSeat({ providerId: 'cli', modelId: 'claude' })).toBe(false)
    expect(isGoogleCliSeat({ providerId: 'google', modelId: 'gemini' })).toBe(false)
  })

  it('0.6.34：Grok Build・Muse Code は、設定なしで候補に出す（ログインしていないと分かったものだけ外す）。呼び出しに印は付けない', async () => {
    const host = fakeHost(() => ok([{ type: 'result', result: 'はい' }]))
    const base = host.status
    host.status = async () => [...(await base()), { kind: 'grok', loggedIn: null, method: null }, { kind: 'muse', loggedIn: null, method: null }]
    // optIn を渡さなくても出る（Kiro CLI だけが、設定でオンにする席）
    const provider = createCliSeatProvider({ host, newId: () => 'req-o' })
    let list = await provider.listModels()
    expect(list.find((m) => m.id === 'grok')).toMatchObject({ supportsImages: false, supportsWebSearch: false })
    expect(list.find((m) => m.id === 'grok')?.name).toMatch(/（CLI）/)
    expect(list.find((m) => m.id === 'muse')?.name).toMatch(/（CLI）/)
    expect(list.find((m) => m.id === 'grok')?.name).not.toMatch(/規約/)
    await provider.streamChat({ model: 'grok', messages: [{ role: 'user', content: 'hi' }] })
    expect(host.inputs[0]).toMatchObject({ kind: 'grok', webSearch: false })
    expect(host.inputs[0].optIn).toBeUndefined()
    expect(host.inputs[0].googleLogin).toBeUndefined()
    await provider.streamChat({ model: 'muse', messages: [{ role: 'user', content: 'hi' }] })
    expect(host.inputs[1]).toMatchObject({ kind: 'muse' })
    expect(host.inputs[1].optIn).toBeUndefined()
    // 「ログインしていない」と分かったものは出さない
    host.status = async () => [{ kind: 'grok', loggedIn: false, method: null }, { kind: 'muse', loggedIn: null, method: null }]
    list = await provider.listModels()
    expect(list.map((m) => m.id)).toEqual(['muse'])
    // 自動では選ばない席（ログインは呼んだときに分かる）。ただし、設定でオンにする席ではない
    expect(LOGIN_AT_CALL_CLI_SEAT_KINDS).toEqual(expect.arrayContaining(['grok', 'muse']))
    expect(OPT_IN_CLI_SEAT_KINDS).toEqual(['kiro'])
    expect(isManualCliSeat({ providerId: 'cli', modelId: 'grok' })).toBe(false)
    expect(isManualCliSeat({ providerId: 'cli', modelId: 'muse' })).toBe(false)
    expect(isManualCliSeat({ providerId: 'cli', modelId: 'gemini' })).toBe(true)
    expect(isManualCliSeat({ providerId: 'cli', modelId: 'antigravity' })).toBe(false)
    expect(isManualCliSeat({ providerId: 'cli', modelId: 'claude' })).toBe(false)
    expect(canPlayCheck({ ...makeSeat('g'), providerId: 'cli', modelId: 'grok' })).toBe(false)
  })

  it('0.6.33：GitHub Copilot CLI は設定なしで、Kiro CLI は設定でオンにしたときだけ、候補に出す。答えは、ふつうの文字で読む', async () => {
    const on = { kiro: false }
    const plain = (text: string): CliChatOutcome => ({ lines: text.split('\n'), exitCode: 0, timedOut: false, stopped: false, stderr: '' })
    const host = fakeHost((input) => plain(input.kind === 'copilot' ? '\u001b[1mはい\u001b[0m、読みました。\n\n2行目です。' : '> Kiro の答え'))
    const base = host.status
    host.status = async () => [...(await base()), { kind: 'copilot', loggedIn: null, method: null }, { kind: 'kiro', loggedIn: true, method: 'subscription' }]
    const provider = createCliSeatProvider({ host, newId: () => 'req-k', optIn: () => on })
    let list = await provider.listModels()
    // Copilot：設定なしで出す（ログインは、呼んだときに分かる）。画像と、CLI の自前の Web 検索は使わない
    expect(list.find((m) => m.id === 'copilot')).toMatchObject({ name: 'GitHub Copilot CLI', supportsImages: false, supportsWebSearch: false })
    expect(list.some((m) => m.id === 'kiro')).toBe(false)
    await expect(provider.streamChat({ model: 'kiro', messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/^cli_opt_in_off\[kiro\]/)
    const result = await provider.streamChat({ model: 'copilot', messages: [{ role: 'user', content: 'hi' }] })
    expect(result.text).toBe('はい、読みました。\n\n2行目です。')
    expect(result).toMatchObject({ costUsd: 0, subscription: true })
    expect(host.inputs[0]).toMatchObject({ kind: 'copilot' })
    expect(host.inputs[0].optIn).toBeUndefined()
    // Kiro：オンにしたら、注意つきで出す
    on.kiro = true
    list = await provider.listModels()
    expect(list.find((m) => m.id === 'kiro')?.name).toMatch(/AWS のログインで動く・規約に当たるおそれ/)
    const kiro = await provider.streamChat({ model: 'kiro', messages: [{ role: 'user', content: 'hi' }] })
    expect(kiro.text).toBe('> Kiro の答え')
    expect(host.inputs.at(-1)).toMatchObject({ kind: 'kiro', optIn: true })
    expect(isManualCliSeat({ providerId: 'cli', modelId: 'kiro' })).toBe(true)
    expect(isManualCliSeat({ providerId: 'cli', modelId: 'copilot' })).toBe(false)
    // 作業者（コーディングエージェント）の候補には、出さない
    expect(WORKER_AGENT_KINDS).not.toContain('copilot')
    expect(WORKER_AGENT_KINDS).not.toContain('kiro')
    expect(WORKER_AGENT_KINDS).toContain('muse')
    expect(isSeatOnlyAgentKind('kiro') && !isSeatOnlyAgentKind('claude')).toBe(true)
    // データの送り先の会社は、モデルで決まる（分からなければ、ツールの会社）
    expect(vendorOfSeat({ providerId: 'cli', modelId: 'copilot' })).toBe('github')
    expect(vendorOfSeat({ providerId: 'cli', modelId: 'copilot:claude-sonnet-4.5' })).toBe('anthropic')
    expect(vendorOfSeat({ providerId: 'cli', modelId: 'kiro' })).toBe('aws')
    // 失敗して、ログインしていないと出たら、ログインの手順を出せる失敗にする
    expect(() => readCliOutcome('copilot', { lines: [], exitCode: 1, timedOut: false, stopped: false, stderr: 'Error: not logged in' })).toThrow(/^agent_not_logged_in\[copilot\]/)
    // 0.6.52：Muse Code の「資格情報が無い」も、ログインしていない扱い（ログインの手順を出す）
    expect(() => readCliOutcome('muse', { lines: [], exitCode: 1, timedOut: false, stopped: false, stderr: 'missing meta credentials: run `muse login` or set META_API_KEY' })).toThrow(/^agent_not_logged_in\[muse\]/)
    expect(() => readCliOutcome('kiro', { lines: [''], exitCode: 1, timedOut: false, stopped: false, stderr: 'boom' })).toThrow(/^cli_failed\[kiro\] exit 1/)
  })

  it('席の候補は、ログインしてある CLI だけ（0.6.30：agy は、ログインしていないと分かったときだけ出さない）', async () => {
    const host = fakeHost(() => ok([]))
    const provider = createCliSeatProvider({ host })
    const ids = (await provider.listModels()).map((m) => m.id)
    expect(ids).toContain('claude')
    expect(ids).toContain('claude:opus')
    expect(ids.some((id) => id.startsWith('codex'))).toBe(false)
    expect(ids).toContain('antigravity')
    host.status = async () => [{ kind: 'antigravity', loggedIn: false, method: null }]
    expect((await provider.listModels()).map((m) => m.id)).toEqual([])
  })

  it('会話を1つの指示にする（決まりごと・読むだけの断り・会話）', () => {
    const prompt = cliPrompt([
      { role: 'system', content: 'あなたはマネージャーです' },
      { role: 'user', content: '計画を作って', attachments: [{ name: 'a.pdf', kind: 'pdf', mime: 'application/pdf', data: 'AA' }] },
      { role: 'assistant', content: '前の答え' },
      { role: 'user', content: '続けて' },
    ])
    expect(prompt).toContain('あなたはマネージャーです')
    expect(prompt).toContain('読むだけ')
    expect(prompt).toContain('## 利用者\n\n計画を作って')
    expect(prompt).toContain('a.pdf')
    expect(prompt.indexOf('前の答え')).toBeLessThan(prompt.indexOf('続けて'))
  })

  it('Claude Code：structured_output を答えにし、契約なら料金は 0（契約の枠）', () => {
    const r = readCliOutcome(
      'claude',
      ok([
        { type: 'system', subtype: 'init', session_id: 's', apiKeySource: 'none' },
        { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9 } },
        { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { ok: true }, total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 5 } },
      ]),
      { jsonSchema: { name: 'x', schema: {} } },
    )
    expect(JSON.parse(r.text)).toEqual({ ok: true })
    expect(r.costUsd).toBe(0)
    expect(r.subscription).toBe(true)
    expect(r.limitWarning).toEqual({ type: 'five_hour', utilization: 0.9 })
    expect(r.usage?.completionTokens).toBe(5)
  })

  it('Claude Code を API キーで動かしたら、料金を数える', () => {
    const r = readCliOutcome(
      'claude',
      ok([
        { type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY' },
        { type: 'result', subtype: 'success', is_error: false, result: 'こんにちは', total_cost_usd: 0.25 },
      ]),
    )
    expect(r).toMatchObject({ text: 'こんにちは', costUsd: 0.25, subscription: false })
  })

  it('Codex CLI：最後の発言を答えにする。JSON の前後の説明は外す', () => {
    const r = readCliOutcome(
      'codex',
      ok([
        { type: 'thread.started', thread_id: 't' },
        { type: 'item.completed', item: { type: 'agent_message', text: '答えです {"a":1} 以上' } },
        { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } },
      ]),
      { jsonSchema: { name: 'x', schema: {} } },
      'plan',
    )
    expect(r.text).toBe('{"a":1}')
    expect(r.subscription).toBe(true)
  })

  it('ログインしていない・枠の上限・時間切れは、それぞれの失敗にする（画面が、手順や戻る時刻を出せる形）', () => {
    expect(() => readCliOutcome('codex', { lines: [], exitCode: 1, timedOut: false, stopped: false, stderr: 'Error: Not logged in. Run codex login' })).toThrow(/^agent_not_logged_in\[codex\]/)
    expect(() =>
      readCliOutcome('claude', ok([{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1900000000 } }, { type: 'result', is_error: true, result: 'limit' }])),
    ).toThrow(/^agent_usage_limit\[claude\] five_hour 1900000000:/)
    expect(() => readCliOutcome('claude', { lines: [], exitCode: null, timedOut: true, stopped: false, stderr: '' })).toThrow(/^cli_timeout/)
    expect(() => readCliOutcome('codex', { lines: [], exitCode: 2, timedOut: false, stopped: false, stderr: 'boom' })).toThrow(/^cli_failed\[codex\]/)
  })

  it('呼び出し：指示・スキーマ・画像・仕上げの作業フォルダを渡す。OpenCode の Claude は断る', async () => {
    const host = fakeHost(() => ok([{ type: 'result', subtype: 'success', is_error: false, result: 'はい' }]))
    const provider = createCliSeatProvider({ host, newId: () => 'req-1' })
    const r = await provider.streamChat({
      model: 'claude:sonnet',
      messages: [{ role: 'user', content: '見て', attachments: [{ name: 'p.png', kind: 'image', mime: 'image/png', data: 'iVBO' }] }],
      jsonSchema: { name: 'review', schema: { type: 'object' } },
      webSearch: true,
      integrationRun: 'run-9',
    })
    expect(r.text).toBe('はい')
    expect(host.inputs[0]).toMatchObject({ requestId: 'req-1', kind: 'claude', model: 'sonnet', schema: { type: 'object' }, webSearch: true, integrationRun: 'run-9', images: [{ mime: 'image/png', data: 'iVBO' }] })
    expect(host.inputs[0].reviewTask).toBeUndefined()
    // 0.5.2：作業の確認では、その作業のエージェントの作業用のコピーも渡す（実行の ID と、作業の印）。実行の ID が無ければ、渡さない
    await provider.streamChat({ model: 'claude:sonnet', messages: [{ role: 'user', content: '確かめて' }], integrationRun: 'run-9', reviewTask: 't1' })
    expect(host.inputs[1]).toMatchObject({ integrationRun: 'run-9', reviewTask: 't1' })
    await provider.streamChat({ model: 'claude:sonnet', messages: [{ role: 'user', content: '確かめて' }], reviewTask: 't1' })
    expect(host.inputs[2].reviewTask).toBeUndefined()
    await expect(provider.streamChat({ model: 'opencode:anthropic/claude-opus-5', messages: [] })).rejects.toThrow(/forbidden/)
  })

  it('0.6.15：ふつうの発言にだけ、言葉で開く道具の会話を渡す（Claude Code と Codex だけ。JSON の形・仕上げの判定・計画では渡さない）', async () => {
    const host = fakeHost(() => ok([{ type: 'result', subtype: 'success', is_error: false, result: 'はい' }]))
    const provider = createCliSeatProvider({ host, newId: () => 'req-o' })
    await provider.streamChat({ model: 'claude', messages: [{ role: 'user', content: 'ゲーム開いて' }], openConv: 'c1' })
    expect(host.inputs[0].openConv).toBe('c1')
    await provider.streamChat({ model: 'codex', messages: [{ role: 'user', content: 'x' }], openConv: 'c1', jsonSchema: { name: 'p', schema: { type: 'object' } } })
    expect(host.inputs[1].openConv).toBeUndefined()
    await provider.streamChat({ model: 'codex', messages: [{ role: 'user', content: 'x' }], openConv: 'c1', integrationRun: 'r9' })
    expect(host.inputs[2].openConv).toBeUndefined()
    await provider.streamChat({ model: 'opencode:openai/gpt-5', messages: [{ role: 'user', content: 'x' }], openConv: 'c1' })
    expect(host.inputs[3].openConv).toBeUndefined()

    // 実行の側：ふつうの発言なら、会話と、指示に足す文を渡す。計画（JSON の形）では、渡さない
    const s: Seat = { ...makeSeat('a'), providerId: 'cli', modelId: 'claude' }
    const ctx = new RunContext({ runId: 'r1', seats: [s], transcript: [userEntry('ゲーム開いて')], resolveProvider: () => provider, budgetUsd: 0, openConv: { convId: 'c1', note: 'OPEN-NOTE' } })
    const step = { id: 'st', seatIds: [s.id], order: 'sequential' as const, context: { type: 'transcript' as const, view: 'all' as const }, kind: 'message' as const }
    await ctx.call(step, s, [{ role: 'system', content: '決まり' }, { role: 'user', content: 'ゲーム開いて' }])
    expect(host.inputs[4].openConv).toBe('c1')
    expect(host.inputs[4].prompt).toContain('OPEN-NOTE')
    await ctx.call({ ...step, id: 'plan', kind: 'plan' as const, jsonSchema: { name: 'p', schema: { type: 'object' } } }, s, [{ role: 'user', content: 'x' }])
    expect(host.inputs[5].openConv).toBeUndefined()
    expect(host.inputs[5].prompt).not.toContain('OPEN-NOTE')
  })

  it('停止ボタンで、動いている CLI を止める', async () => {
    const controller = new AbortController()
    const host = fakeHost(() => {
      controller.abort()
      return { lines: [], exitCode: null, timedOut: false, stopped: true, stderr: '' }
    })
    const provider = createCliSeatProvider({ host, newId: () => 'req-2' })
    await expect(provider.streamChat({ model: 'codex', messages: [{ role: 'user', content: 'x' }], signal: controller.signal })).rejects.toThrow(/Abort/)
    expect(host.stopped).toEqual(['req-2'])
  })

  it('ドルの予算の代わりに、呼び出しの回数で止める', async () => {
    const host = fakeHost(() => ok([{ type: 'result', subtype: 'success', is_error: false, result: 'はい' }]))
    const provider = createCliSeatProvider({ host })
    const s: Seat = { ...makeSeat('a'), providerId: 'cli', modelId: 'claude' }
    const ctx = new RunContext({ runId: 'r1', seats: [s], transcript: [userEntry('やあ')], resolveProvider: () => provider, budgetUsd: 0, cliLimits: { maxCalls: 2, maxMinutes: 60 } })
    const step = { id: 'st', seatIds: [s.id], order: 'sequential' as const, context: { type: 'transcript' as const, view: 'all' as const }, kind: 'message' as const }
    const first = await ctx.call(step, s, [{ role: 'user', content: 'x' }])
    expect(first).toMatchObject({ status: 'done', costUsd: 0, subscription: true })
    expect(await ctx.call(step, s, [{ role: 'user', content: 'x' }])).not.toBeNull()
    expect(await ctx.call(step, s, [{ role: 'user', content: 'x' }])).toBeNull()
    expect(ctx.budgetBlock).toMatchObject({ limit: 'calls' })
  })

  it('時間の上限でも止める', async () => {
    let now = 0
    const host = fakeHost(() => ok([{ type: 'result', subtype: 'success', is_error: false, result: 'はい' }]))
    const s: Seat = { ...makeSeat('a'), providerId: 'cli', modelId: 'codex' }
    const ctx = new RunContext({ runId: 'r1', seats: [s], transcript: [], resolveProvider: () => createCliSeatProvider({ host }), budgetUsd: 1, cliLimits: { maxCalls: 50, maxMinutes: 1 }, now: () => now })
    const step = { id: 'st', seatIds: [s.id], order: 'sequential' as const, context: { type: 'transcript' as const, view: 'all' as const }, kind: 'message' as const }
    now = 61_000
    expect(await ctx.call(step, s, [{ role: 'user', content: 'x' }])).toBeNull()
    expect(ctx.budgetBlock).toMatchObject({ limit: 'time' })
  })

  it('キーの無い会社の「別の会社のレビュー」は、ログインしてある CLI で補う（Cursor の auto は候補にしない）', () => {
    const choices = reviewerChoices([], {
      models: { cli: [{ id: 'claude', name: 'c', billing: 'plan' }, { id: 'claude:opus', name: 'o', billing: 'plan' }, { id: 'codex', name: 'x', billing: 'plan' }, { id: 'cursor', name: 'u', billing: 'plan' }] },
      keys: {},
    } as never)
    expect(choices).toEqual([
      { providerId: 'cli', modelId: 'claude', vendor: 'anthropic' },
      { providerId: 'cli', modelId: 'codex', vendor: 'openai' },
    ])
  })

  it('契約だけの会話（preferCli）では、キーがあっても、ログインしてある CLI を先に選ぶ。CLI の無い会社は、席で選んだ API のモデルで補う', () => {
    // 候補は、利用者が選んだものだけ：この会話の席のモデル（キーが使えるもの）と、ログインしてある CLI
    const seats = [
      { providerId: 'openai', modelId: 'gpt-t' },
      { providerId: 'google', modelId: 'gemini-h' },
      { providerId: 'anthropic', modelId: 'claude-s' },
    ]
    const ctx = {
      models: { cli: [{ id: 'codex', name: 'x', billing: 'plan' }] },
      usable: (p: string) => p === 'openai' || p === 'google',
      providerOrder: ['openai', 'google'],
    } as never
    // キーの無い会社（anthropic）の席は、候補にしない
    expect(reviewerChoices(seats, ctx).map((c) => c.providerId)).toEqual(['openai', 'google'])
    expect(reviewerChoices(seats, ctx, { preferCli: true })).toEqual([
      { providerId: 'cli', modelId: 'codex', vendor: 'openai' },
      { providerId: 'google', modelId: 'gemini-h', vendor: 'google' },
    ])
  })
})
