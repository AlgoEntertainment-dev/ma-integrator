import { describe, expect, it } from 'vitest'
import { createMockProvider } from '../engine'
import { AGENT_SOURCES, applyProbe, noteVersions, probeTargets, readProbe, readVersion, RETRY_LIMIT, validVersion, versionUrl, type AgentWatchState, type ProbeRaw } from './agentWatch'
import { gateIssue } from './fixGuard'
import {
  agentChangeIssue,
  agentKeyIssue,
  agentProbeIssue,
  agentSkippedIssue,
  changelogIssue,
  DECISION_PREFIX,
  LABELS,
  newsIssue,
  shouldAutoFix,
  termsIssue,
} from './issues'
import { extractJson, judgeAgentChange, judgeTerms, readAgentChangeJudgement, readTermsJudgement } from './judge'
import { freshNews, markNews, NEWS_SUBJECTS, readNews, searchNews, type NewsItem } from './news'

const NOW = '2026-11-17T00:00:00.000Z'

describe('エージェントの新しい版の検出', () => {
  it('版の出どころ（npm の公開情報・公式のインストーラーが読む一覧）から、いちばん新しい版を読む', () => {
    expect(versionUrl(AGENT_SOURCES.claude.version)).toBe('https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags')
    expect(readVersion(AGENT_SOURCES.claude.version, '{"stable":"2.1.311","latest":"2.1.326","next":"2.1.327"}')).toBe('2.1.326')
    expect(readVersion(AGENT_SOURCES.antigravity.version, '{"version":"1.5.9","url":"https://example.com/x.tar.gz","sha512":"00"}')).toBe('1.5.9')
    // 形の違う応答・コマンドの引数に入れられない版は、受け付けない
    for (const bad of ['<html>', '{}', '{"latest":""}', '{"latest":"1.0.0; rm -rf /"}', '{"latest":"--global"}', '{"latest":7}']) {
      expect(() => readVersion(AGENT_SOURCES.codex.version, bad)).toThrow()
    }
    expect(validVersion('0.68.0-preview.1')).toBe(true)
    expect(validVersion('1.0.0 x')).toBe(false)
  })

  it('確かめるのは、初めて・新しい版・前回が「あとでやり直す」のとき。同じ版を、毎日は動かさない', () => {
    const fetched = { claude: { version: '2.1.326' }, codex: { version: '0.169.0' }, gemini: { error: 'HTTP 503' } }
    // 初めて：記録が無い
    expect(probeTargets({}, fetched)).toEqual([
      { kind: 'claude', version: '2.1.326', reason: 'first' },
      { kind: 'codex', version: '0.169.0', reason: 'first' },
    ])
    const state: AgentWatchState = {
      claude: { failures: 0, version: '2.1.326', checked: { version: '2.1.326', at: NOW, verdict: 'ok' } },
      codex: { failures: 0, version: '0.168.0', checked: { version: '0.168.0', at: NOW, verdict: 'broken' } },
      gemini: { failures: 0, version: '0.68.0', checked: { version: '0.68.0', at: NOW, verdict: 'unavailable' } },
    }
    // 同じ版（通ったあと）は、動かさない。新しい版は、動かす。版を取れなかったものは、動かさない
    expect(probeTargets(state, fetched)).toEqual([{ kind: 'codex', version: '0.169.0', reason: 'new' }])
    // 同じ版でも、前回が時間切れなどだったら、やり直す。壊れていた・飛ばしたあとは、同じ版ではやり直さない
    expect(probeTargets(state, { gemini: { version: '0.68.0' } })).toEqual([{ kind: 'gemini', version: '0.68.0', reason: 'retry' }])
    expect(probeTargets({ codex: { failures: 0, checked: { version: '0.169.0', at: NOW, verdict: 'skipped' } } }, fetched).map((t) => t.kind)).toEqual(['claude'])
    // 週に1回の定期：版が分かるもの全部（版を取れなかった回は、最後に見た版で）
    expect(probeTargets(state, fetched, true).map((t) => `${t.kind}@${t.version}:${t.reason}`)).toEqual(['claude@2.1.326:weekly', 'codex@0.169.0:weekly', 'gemini@0.68.0:weekly'])
  })

  it('取れた版を記録し、新しい版が出たものを返す。取れなかった回数を数える', () => {
    const first = noteVersions({}, { claude: { version: '2.1.326' }, codex: { error: 'HTTP 404' } }, NOW)
    expect(first.updated).toEqual([])
    expect(first.state).toEqual({ claude: { failures: 0, version: '2.1.326', seenAt: NOW }, codex: { failures: 1, lastError: 'HTTP 404' } })
    const second = noteVersions(first.state, { claude: { version: '2.1.327' }, codex: { error: 'HTTP 404' } }, '2026-11-18T00:00:00.000Z')
    expect(second.updated).toEqual([{ kind: 'claude', from: '2.1.326', to: '2.1.327' }])
    expect(second.state.codex?.failures).toBe(2)
    expect(noteVersions(second.state, { codex: { version: '0.169.0' } }, NOW).state.codex).toMatchObject({ failures: 0, version: '0.169.0' })
  })
})

const claudeLines = (file = 'hello.txt'): string[] => [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1' }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: file } }] } }),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'hello.txt を作りました。', session_id: 's-1', total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5 } }),
]
const okRaw: ProbeRaw = { found: true, version: '2.1.326 (Claude Code)', exitCode: 0, timedOut: false, stderr: '', files: ['hello.txt'], lines: claudeLines() }

describe('エージェントを実際に動かした結果の読み取り', () => {
  it('起動・出力の読み取り（アプリと同じ読み取り方）・ファイルの書き換えが、すべて通れば「通った」', () => {
    expect(readProbe('claude', '2.1.326', okRaw)).toEqual({ kind: 'claude', version: '2.1.326 (Claude Code)', verdict: 'ok', checks: { launch: 'ok', output: 'ok', edit: 'ok' } })
    const codex = [JSON.stringify({ type: 'thread.started', thread_id: 't-1' }), JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })]
    expect(readProbe('codex', '0.169.0', { ...okRaw, version: undefined, lines: codex })).toMatchObject({ verdict: 'ok', version: '0.169.0' })
    const agy = [JSON.stringify({ event: 'init', permission_mode: 'request-review' }), JSON.stringify({ event: 'result', conversation_id: 'c-1', status: 'SUCCESS', response: 'done', usage: { input_tokens: 1, output_tokens: 1 } })]
    expect(readProbe('antigravity', '1.5.9', { ...okRaw, lines: agy }).verdict).toBe('ok')
  })

  it('出力の形が変わって読めない・引数を断られた・ファイルを書けなかった、は「壊れている」', () => {
    // 出力の形が変わった（終わりの行の種類の名前が違う）：アプリの読み取り方では、成功が分からない
    const renamed = readProbe('claude', '2.2.0', { ...okRaw, lines: [JSON.stringify({ kind: 'final', ok: true, text: 'done' })] })
    expect(renamed).toMatchObject({ verdict: 'broken', checks: { launch: 'ok', output: 'fail', edit: 'ok' } })
    expect(renamed.reason).toContain('出力を読み取る')
    // 引数を断られて、すぐ終わった
    const refused = readProbe('claude', '2.2.0', { found: true, exitCode: 1, timedOut: false, stderr: "error: unknown option '--permission-mode'", files: [], lines: [] })
    expect(refused).toMatchObject({ verdict: 'broken', checks: { launch: 'fail', output: 'fail', edit: 'fail' } })
    expect(refused.detail).toContain('--permission-mode')
    // 動いたが、ファイルの書き換えが許されなかった
    expect(readProbe('claude', '2.2.0', { ...okRaw, files: [] })).toMatchObject({ verdict: 'broken', checks: { launch: 'ok', output: 'ok', edit: 'fail' } })
    // アプリの側が、起動の前に止めた
    expect(readProbe('antigravity', '1.6.0', { found: true, error: 'agent_unsafe_mode', lines: [] }).verdict).toBe('broken')
  })

  it('キーの問題・時間切れ・見つからない、は「壊れている」とは別に扱う', () => {
    const key = readProbe('claude', '2.1.326', { found: true, exitCode: 1, timedOut: false, stderr: 'Invalid API key · Please run /login', files: [], lines: [] })
    expect(key.verdict).toBe('key')
    const quota = [JSON.stringify({ type: 'turn.failed', error: { message: 'You exceeded your current quota' } })]
    expect(readProbe('codex', '0.169.0', { found: true, exitCode: 1, files: [], lines: quota }).verdict).toBe('key')
    expect(readProbe('gemini', '0.68.0', { found: true, exitCode: null, timedOut: true, files: [], lines: [] }).verdict).toBe('unavailable')
    expect(readProbe('claude', '2.1.326', { found: true, exitCode: 1, stderr: 'API Error: 529 overloaded_error', files: [], lines: [] }).verdict).toBe('unavailable')
    expect(readProbe('codex', '0.169.0', { found: false, lines: [] })).toMatchObject({ verdict: 'skipped', skip: 'not_found' })
  })

  it('前に通っていたのに通らなくなったものだけ、修正の下書きに回す。1回も通っていないものは、人に知らせるだけ', () => {
    const broken = readProbe('claude', '2.2.0', { ...okRaw, files: [] })
    const never = applyProbe(undefined, broken, NOW)
    expect(never.event).toBe('never_passed')
    expect(never.entry.checked).toEqual({ version: broken.version, at: NOW, verdict: 'broken' })
    const passed = applyProbe(undefined, readProbe('claude', '2.1.326', okRaw), NOW)
    expect(passed.event).toBe('ok')
    expect(passed.entry.passed?.version).toBe('2.1.326 (Claude Code)')
    expect(applyProbe(passed.entry, broken, NOW).event).toBe('regression')
    // 知らせ：通らなくなったもの＝自動修正。1回も通っていないもの＝要対応（修正の下書きには回らない）
    const regression = agentProbeIssue('Claude Code', broken, 'regression', '2.1.326', 'Changed the result event')
    expect(regression.title).toBe('［自動修正］エージェントの動作確認の失敗：Claude Code')
    expect(regression.labels).toEqual([LABELS.fix, LABELS.agent])
    expect(regression.body).toContain('build_args')
    expect(regression.body).toContain('Changed the result event')
    expect(shouldAutoFix(regression)).toBe(true)
    const first = agentProbeIssue('Claude Code', broken, 'never_passed')
    expect(first.title).toContain('［要対応］')
    expect(shouldAutoFix(first)).toBe(false)
  })

  it('時間切れは、次の回にやり直し、続いたら壊れているものとして知らせる。キーの問題は、人に知らせる', () => {
    const slow = readProbe('gemini', '0.68.0', { found: true, timedOut: true, files: [], lines: [] })
    let entry = applyProbe({ failures: 0, passed: { version: '0.67.0', at: NOW } }, slow, NOW)
    for (let i = 1; i < RETRY_LIMIT - 1; i++) {
      expect(entry.event).toBe('retry')
      entry = applyProbe(entry.entry, slow, NOW)
    }
    expect(entry.event).toBe('retry')
    const last = applyProbe(entry.entry, slow, NOW)
    expect(last.event).toBe('regression')
    expect(last.entry.checked?.verdict).toBe('broken')
    const key = applyProbe(undefined, { kind: 'codex', version: '0.169.0', verdict: 'key' }, NOW)
    expect(key.event).toBe('key')
    const issue = agentKeyIssue('Codex CLI', AGENT_SOURCES.codex.keyEnv)
    expect(issue.title).toBe('［要対応］確認用のキーが使えません：Codex CLI')
    expect(issue.body).toContain('`CODEX_API_KEY` か `OPENAI_API_KEY`')
    expect(shouldAutoFix(issue)).toBe(false)
  })

  it('キーが無くて動かせないときは、理由を1回だけ知らせる（新しい版が出るたびには、知らせない）', () => {
    const skipped = { kind: 'claude' as const, version: '2.1.326', verdict: 'skipped' as const, skip: 'no_key' as const, reason: '確認用のキー（GitHub の秘密情報 ANTHROPIC_API_KEY）が、登録されていません' }
    const first = applyProbe(undefined, skipped, NOW)
    expect(first.event).toBe('skipped')
    expect(applyProbe(first.entry, { ...skipped, version: '2.1.327' }, NOW).event).toBe('skipped_again')
    // 理由が変わったら、もう一度知らせる。通ったら、控えを消す
    expect(applyProbe(first.entry, { ...skipped, skip: 'install' }, NOW).event).toBe('skipped')
    expect(applyProbe(first.entry, readProbe('claude', '2.1.326', okRaw), NOW).entry.skipped).toBeUndefined()
    const issue = agentSkippedIssue('Claude Code', '2.1.326', skipped.reason)
    expect(issue.title).toBe('［お知らせ］エージェントの動作確認をしていません：Claude Code')
    expect(issue.body).toContain('ANTHROPIC_API_KEY')
  })
})

describe('エージェントの変更履歴と、規約のページの判定', () => {
  const source = { name: 'Claude Code の変更履歴', url: 'https://example.com/CHANGELOG.md' }

  it('「直せば済む」になるのは、そう答え、かつ「人の判断が要るものは含まない」と、はっきり答えたときだけ', () => {
    const fix = { verdict: 'needs_fix', policy: false, summary: '--permission-mode が --permissions に変わった', affected: ['crates/core/src/agents.rs の --permission-mode'], deadline: '' }
    expect(readAgentChangeJudgement(fix)).toEqual({ verdict: 'needs_fix', summary: fix.summary, affected: fix.affected })
    expect(readAgentChangeJudgement({ ...fix, verdict: 'irrelevant' }).verdict).toBe('irrelevant')
    // 提供の終了・名前の変更・契約の条件の変更を含む（policy）なら、何と答えても、人の判断に回す
    expect(readAgentChangeJudgement({ ...fix, policy: true }).verdict).toBe('needs_decision')
    expect(readAgentChangeJudgement({ ...fix, verdict: 'irrelevant', policy: true }).verdict).toBe('needs_decision')
    // 形の違う答え・印の無い答えも、人の判断に回す
    for (const odd of [{}, { ...fix, policy: undefined }, { ...fix, policy: 'false' }, { ...fix, verdict: 'auto_fix' }, { verdict: 'needs_fix' }]) {
      expect(readAgentChangeJudgement(odd).verdict).toBe('needs_decision')
    }
    expect(readAgentChangeJudgement({}).summary).toContain('要確認')
  })

  it('AI に、アプリの引数の組み立てと出力の読み取りを渡して、判定させる', async () => {
    const provider = createMockProvider({ id: 'anthropic', respond: () => '{"verdict":"needs_decision","policy":true,"summary":"Gemini CLI の個人向けの提供が終わる","affected":[],"deadline":"2027-01-31"}' })
    const judged = await judgeAgentChange(provider, 'judge-model', source, 'Gemini CLI will be discontinued', 'build_args ...')
    expect(judged).toEqual({ verdict: 'needs_decision', summary: 'Gemini CLI の個人向けの提供が終わる', affected: [], deadline: '2027-01-31' })
    expect(provider.requests[0].jsonSchema?.name).toBe('agent_change_judgement')
    expect(provider.requests[0].messages[1].content).toContain('build_args ...')
    expect(provider.requests[0].messages[1].content).toContain('Gemini CLI will be discontinued')
  })

  it('知らせ：直せば済むものは自動修正、人の判断が要るものは［判断が要る］で、修正の下書きには回らない', () => {
    const fix = agentChangeIssue(source, { verdict: 'needs_fix', summary: '終わりの行の is_error が error に変わった', affected: ['src/engine/agents.ts'] }, 'Renamed is_error')
    expect(fix.title).toBe('［自動修正］エージェントの変更：Claude Code の変更履歴：終わりの行の is_error が error に変わった')
    expect(fix.labels).toEqual([LABELS.fix, LABELS.agent])
    expect(shouldAutoFix(fix)).toBe(true)
    const decision = agentChangeIssue(source, { verdict: 'needs_decision', summary: 'コマンドの名前が変わる', affected: [] }, 'claude is now called code')
    expect(decision.title.startsWith(`${DECISION_PREFIX}エージェントの変更：`)).toBe(true)
    expect(decision.labels).toEqual([LABELS.decision, LABELS.agent])
    expect(decision.body).toContain('claude is now called code')
    expect(shouldAutoFix(decision)).toBe(false)
  })

  it('規約の変更は、どう答えても「直せば済む」にならない。変わったところの要約を知らせる', async () => {
    expect(readTermsJudgement({ affectsUse: false, summary: 'リンクの差し替えだけ', points: [] }).verdict).toBe('info')
    for (const odd of [{}, { affectsUse: true, summary: 'x' }, { affectsUse: 'no', summary: 'x' }, { affectsUse: false }, { verdict: 'needs_fix', summary: 'x' }]) {
      expect(readTermsJudgement(odd).verdict).toBe('needs_decision')
    }
    const page = { name: 'Claude Code の「Legal and compliance」', url: 'https://example.com/legal' }
    const provider = createMockProvider({ id: 'anthropic', respond: () => '{"affectsUse":true,"summary":"契約のログインで、ほかの製品から動かすことについての記述が変わった。","points":["増えた：製品に組み込むときの条件","消えた：利用者が自分の契約で使えるという一文"]}' })
    const judged = await judgeTerms(provider, 'judge-model', page, 'Customers may not ...', 'Nor does it prevent an end user ...')
    expect(judged.verdict).toBe('needs_decision')
    const prompt = provider.requests[0].messages[1].content
    expect(prompt).toContain('Customers may not ...')
    expect(prompt).toContain('Nor does it prevent an end user ...')
    expect(prompt).toContain('このアプリの使い方')

    const issue = termsIssue(page, judged, 'Customers may not ...', 'Nor does it prevent an end user ...')
    expect(issue.title).toBe('［判断が要る］規約の変更：Claude Code の「Legal and compliance」：契約のログインで、ほかの製品から動かすことについての記述が変わった。')
    expect(issue.labels).toEqual([LABELS.decision, LABELS.terms])
    expect(issue.body).toContain('消えた：利用者が自分の契約で使えるという一文')
    expect(issue.body).toContain('Nor does it prevent an end user ...')
    const info = termsIssue(page, { verdict: 'info', summary: 'リンクの差し替えだけ', points: [] }, 'a', '')
    expect(info.title.startsWith('［お知らせ］規約の変更：')).toBe(true)
    expect(info.labels).toEqual([LABELS.terms])
    expect(shouldAutoFix(issue) || shouldAutoFix(info)).toBe(false)
  })
})

describe('人の判断が要るものは、自動では直さない（決まりを、コードで守る）', () => {
  const news: NewsItem = { kind: 'end_of_service', title: 'Gemini CLI の提供が終わる', summary: '2027年に終わる', urls: ['https://example.com/a'] }

  it('修正の下書きに回るのは、auto-fix のラベルがあり、判断・規約・ニュースの印が無い知らせだけ', () => {
    expect(shouldAutoFix(changelogIssue({ id: 'x', name: 'X', url: 'u' }, { relevant: true, summary: 's', affected: [] }, 'a'))).toBe(true)
    expect(shouldAutoFix({ title: '［要対応］x', labels: [LABELS.monitor] })).toBe(false)
    // 間違って auto-fix のラベルが付いても、判断・規約・ニュースの印があれば、回さない
    for (const label of [LABELS.decision, LABELS.terms, LABELS.news]) {
      expect(shouldAutoFix({ title: '［自動修正］x', labels: [LABELS.fix, label] })).toBe(false)
    }
    expect(shouldAutoFix({ title: `${DECISION_PREFIX}x`, labels: [LABELS.fix] })).toBe(false)
    expect(shouldAutoFix({ ...newsIssue({ name: 'Gemini CLI' }, [news]), labels: [LABELS.fix, LABELS.news] })).toBe(false)
  })

  it('修正のワークフローの入口でも、判断・規約・ニュースの知らせを断る', () => {
    expect(gateIssue({ title: '［自動修正］動作確認の失敗：openai / gpt', labels: ['automation', LABELS.fix, LABELS.apiChange] })).toEqual({ allowed: true, mode: 'api' })
    expect(gateIssue({ title: '［自動修正］エージェントの動作確認の失敗：Claude Code', labels: [LABELS.fix, LABELS.agent] })).toEqual({ allowed: true, mode: 'agent' })
    for (const issue of [
      { title: '［判断が要る］エージェントの変更：x', labels: [LABELS.agent] },
      { title: '［お知らせ］規約の変更：x', labels: [LABELS.terms] },
      { title: '［自動修正］x', labels: [LABELS.fix, LABELS.decision] },
      newsIssue({ name: 'OpenAI の API' }, [news]),
    ]) {
      const gate = gateIssue(issue)
      expect(gate.allowed).toBe(false)
      expect(gate.reason).toContain('自動では直しません')
    }
  })

})

describe('週に1回のニュースの検索', () => {
  const sources = [{ url: 'https://blog.example.com/gemini-cli-sunset/', title: 'Sunset' }, { url: 'https://example.com/pricing?utm_source=x' }]
  const reply = [
    '検索の結果をまとめます。',
    '```json',
    JSON.stringify({
      items: [
        { kind: 'end_of_service', title: 'Gemini CLI の個人向けの提供が終わる', summary: '2027-01-31 に終わる。', date: '2027-01-31', urls: ['https://blog.example.com/gemini-cli-sunset'] },
        { kind: 'pricing', title: '料金が変わる', summary: '入力が値上げ。', date: '', urls: ['https://example.com/pricing'] },
        { kind: 'terms', title: '出どころを作った話', summary: 'x', date: '', urls: ['https://made-up.example.com/terms'] },
        { kind: 'new_model', title: '新しいモデル', summary: 'x', date: '', urls: ['https://example.com/pricing'] },
        { kind: 'rename', title: '出どころなし', summary: 'x', date: '', urls: [] },
      ],
    }),
    '```',
  ].join('\n')

  it('出どころの URL が、提供元が返した検索の結果の中にある話だけを採る', () => {
    const { items, dropped } = readNews(reply, sources)
    expect(items).toEqual([
      { kind: 'end_of_service', title: 'Gemini CLI の個人向けの提供が終わる', summary: '2027-01-31 に終わる。', date: '2027-01-31', urls: ['https://blog.example.com/gemini-cli-sunset'] },
      { kind: 'pricing', title: '料金が変わる', summary: '入力が値上げ。', urls: ['https://example.com/pricing'] },
    ])
    expect(dropped).toBe(3)
    // 検索の結果が返ってこなかったら、何も採らない
    expect(readNews(reply, []).items).toEqual([])
    expect(() => readNews('見つかりませんでした。', sources)).toThrow('JSON として読めませんでした')
    expect(extractJson('前置き {"items":[]} 後ろ')).toEqual({ items: [] })
  })

  it('前に知らせた出どころの話は、もう一度は知らせない', () => {
    const { items } = readNews(reply, sources)
    expect(freshNews('gemini-cli', items, {})).toHaveLength(2)
    const seen = markNews('gemini-cli', [items[0]], {}, NOW)
    expect(freshNews('gemini-cli', items, seen).map((i) => i.kind)).toEqual(['pricing'])
    // 末尾の / や、広告用の印が違っても、同じ出どころとみなす。別の相手の控えとは、混ざらない
    expect(freshNews('gemini-cli', [{ ...items[0], urls: ['https://BLOG.example.com/gemini-cli-sunset/?utm_campaign=y'] }], seen)).toEqual([])
    expect(freshNews('google', items, seen)).toHaveLength(2)
    // 1年より前の控えは、消える
    expect(Object.keys(markNews('x', [], { 'x old': '2025-01-01T00:00:00.000Z', 'x new': NOW }, NOW))).toEqual(['x new'])
  })

  it('検索つきで AI を呼ぶ（検索の入口は、差し替えられる）。知らせは［判断が要る］で、出どころの URL が入る', async () => {
    const provider = createMockProvider({ id: 'anthropic', respond: () => ({ text: reply, sources, searchCount: 3 }) })
    const subject = NEWS_SUBJECTS.find((s) => s.id === 'gemini-cli')!
    const found = await searchNews(provider, 'judge-model', subject, '2026-11-17')
    expect(found.items).toHaveLength(2)
    expect(found.searches).toBe(3)
    expect(provider.requests[0].webSearch).toBe(true)
    expect(provider.requests[0].jsonSchema).toBeUndefined()
    expect(provider.requests[0].messages[1].content).toContain('2026-11-17')
    const issue = newsIssue(subject, found.items)
    expect(issue.title).toBe('［判断が要る］ニュース：Gemini CLI：Gemini CLI の個人向けの提供が終わる')
    expect(issue.labels).toEqual([LABELS.decision, LABELS.news])
    expect(issue.body).toContain('- 出どころ：https://blog.example.com/gemini-cli-sunset')
    expect(issue.body).toContain('### 料金の変更：料金が変わる')
    expect(shouldAutoFix(issue)).toBe(false)
    // 調べる相手：対応している接続先（6つ）と、エージェント（4つ）
    expect(NEWS_SUBJECTS.map((s) => s.id)).toEqual(['openrouter', 'openai', 'anthropic', 'google', 'deepseek', 'xai', 'claude-code', 'codex-cli', 'antigravity-cli', 'gemini-cli'])
  })
})
