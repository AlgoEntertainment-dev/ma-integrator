import { describe, expect, it } from 'vitest'
import { createMockProvider } from '../engine'
import { addedLines, looksLikeContent, mentions, normalizePage } from './changelog'
import { AUTOMATION_LABEL, createGitHub, type FetchLike } from './github'
import { agentNewVersionIssue, changelogIssue, changelogUpdateIssue, LABELS, runFailedIssue, shouldAutoFix, staleIssue } from './issues'
import { changePrompt, judgeChange, readChangeJudgement } from './judge'

describe('変更履歴の見比べ', () => {
  const page = `<html><head><style>p{}</style><script>var x = '<p>';</script></head><body>
    <h1>Changelog</h1><p>2026-11-17</p><ul><li>Deprecated <code>max_tokens</code> on /v1/responses &amp; added <b>foo</b></li></ul>
    <!-- hidden --><p>2026-11-01</p><ul><li>New model</li></ul></body></html>`

  it('ページを、比べやすい行の並びにする（タグ・スクリプト・コメントを落とす）', () => {
    expect(normalizePage(page)).toBe(['Changelog', '2026-11-17', 'Deprecated max_tokens on /v1/responses & added foo', '2026-11-01', 'New model'].join('\n'))
    expect(normalizePage('# Title\n\n- a\r\n-   b  \n')).toBe('# Title\n- a\n- b')
  })

  it('前回から増えた行だけを取り出す', () => {
    const before = normalizePage(page.replace(/<p>2026-11-17<\/p><ul>.*?<\/ul>/s, ''))
    expect(addedLines(before, normalizePage(page))).toBe('2026-11-17\nDeprecated max_tokens on /v1/responses & added foo')
    expect(addedLines(normalizePage(page), normalizePage(page))).toBe('')
    expect(addedLines('', 'a\nb\na\nc', 3)).toBe('a\nb')
  })

  it('空のページや、機械からの閲覧を断るページは、中身なしとして扱う', () => {
    expect(looksLikeContent('short')).toBe(false)
    expect(looksLikeContent(`Just a moment...\n${'x'.repeat(1000)}`)).toBe(false)
    expect(looksLikeContent(`Changelog\n${'An entry about the API. '.repeat(40)}`)).toBe(true)
  })

  it('モデルに触れている行と、その前後を抜き出す（表記の違いをそろえて探す）', () => {
    const text = ['Intro', '2026-11-17', 'We released Claude Opus 5.5, the successor to Opus 5.', 'It costs the same.', 'Unrelated', 'Also unrelated'].join('\n')
    expect(mentions(text, 'anthropic/claude-opus-5.5')).toBe('2026-11-17\nWe released Claude Opus 5.5, the successor to Opus 5.\nIt costs the same.')
    expect(mentions(text, 'claude-opus-5-5')).toContain('successor to Opus 5')
    expect(mentions(text, 'x/gpt-9')).toBe('')
    expect(mentions(text, 'a/b')).toBe('')
  })

  it('AI に、このアプリの呼び出し方と、増えた行を渡して、関係するかを判定させる', async () => {
    const source = { name: 'OpenAI の変更履歴', url: 'https://example.com/changelog' }
    expect(changePrompt(source, 'Deprecated max_output_tokens', 'OpenAI: POST /v1/responses, max_output_tokens')).toContain('Deprecated max_output_tokens')
    const provider = createMockProvider({ id: 'anthropic', respond: () => '{"relevant":true,"summary":"max_output_tokens が非推奨になった","affected":["src/providers/openai.ts の max_output_tokens"],"deadline":"2027-03-01"}' })
    expect(await judgeChange(provider, 'judge-model', source, 'x', 'usage')).toEqual({
      relevant: true,
      summary: 'max_output_tokens が非推奨になった',
      affected: ['src/providers/openai.ts の max_output_tokens'],
      deadline: '2027-03-01',
    })
    expect(provider.requests[0].messages[1].content).toContain('usage')
    // 形が違う答えは、見落とさないほう（関係あり・要確認）に倒す
    expect(readChangeJudgement({})).toMatchObject({ relevant: true, summary: expect.stringContaining('要確認'), affected: [] })
    expect(readChangeJudgement({ relevant: false, summary: '新しいモデルの追加だけ', affected: [], deadline: '' })).toEqual({ relevant: false, summary: '新しいモデルの追加だけ', affected: [] })
  })
})

describe('GitHub への知らせ', () => {
  function fakeGitHub(open: { number: number; title: string }[] = []): { fetch: FetchLike; calls: { method: string; path: string; body?: Record<string, unknown> }[] } {
    const calls: { method: string; path: string; body?: Record<string, unknown> }[] = []
    const fetchImpl: FetchLike = async (url, init) => {
      const path = url.replace('https://api.github.com/repos/me/app', '')
      const method = init?.method ?? 'GET'
      calls.push({ method, path, ...(init?.body ? { body: JSON.parse(init.body as string) as Record<string, unknown> } : {}) })
      const headers = new Headers(init?.headers)
      if (headers.get('Authorization') !== 'Bearer t0ken') return new Response('bad credentials', { status: 401 })
      if (method === 'GET' && path.startsWith('/issues?')) return Response.json(open)
      if (method === 'POST' && path === '/issues') return Response.json({ number: 42 })
      if (method === 'GET' && path.includes('/runs?')) return Response.json({ workflow_runs: [{ created_at: '2026-11-17T00:07:00Z', conclusion: 'success', html_url: 'https://github.com/me/app/actions/runs/1' }] })
      if (path.endsWith('/dispatches')) return new Response(null, { status: 204 })
      return Response.json({})
    }
    return { fetch: fetchImpl, calls }
  }
  const draft = { title: '［要対応］確認用のキーが使えません：openai', body: '本文', labels: ['probe-keys'] }

  it('同じ件名の知らせが開いていなければ作る（担当者と、自動の知らせのラベルを付ける）', async () => {
    const gh = fakeGitHub()
    const result = await createGitHub({ repo: 'me/app', token: 't0ken', fetch: gh.fetch, assignee: 'me' }).ensureIssue(draft)
    expect(result).toEqual({ number: 42, created: true })
    expect(gh.calls[0].path).toBe(`/issues?state=open&labels=${AUTOMATION_LABEL}&per_page=100`)
    expect(gh.calls[1]).toEqual({ method: 'POST', path: '/issues', body: { title: draft.title, body: '本文', labels: ['automation', 'probe-keys'], assignees: ['me'] } })
  })

  it('同じ件名の知らせが開いていれば、新しく作らずに本文を更新する（通知を何度も鳴らさない）', async () => {
    const gh = fakeGitHub([{ number: 7, title: draft.title }])
    const result = await createGitHub({ repo: 'me/app', token: 't0ken', fetch: gh.fetch }).ensureIssue(draft)
    expect(result).toEqual({ number: 7, created: false })
    expect(gh.calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual(['GET /issues', 'PATCH /issues/7'])
  })

  it('直ったら、ひとこと書いて閉じる。開いていなければ、何もしない', async () => {
    const gh = fakeGitHub([{ number: 7, title: draft.title }])
    const github = createGitHub({ repo: 'me/app', token: 't0ken', fetch: gh.fetch })
    expect(await github.resolveIssue(draft.title, '直りました')).toBe(7)
    expect(gh.calls.slice(1)).toEqual([
      { method: 'POST', path: '/issues/7/comments', body: { body: '直りました' } },
      { method: 'PATCH', path: '/issues/7', body: { state: 'closed', state_reason: 'completed' } },
    ])
    expect(await github.resolveIssue('別の件名', '直りました')).toBeUndefined()
  })

  it('ほかのワークフローの起動と、いちばん新しい実行の取得', async () => {
    const gh = fakeGitHub()
    const github = createGitHub({ repo: 'me/app', token: 't0ken', fetch: gh.fetch })
    await github.dispatch('auto-fix.yml', 'main', { issue: '42' })
    expect(gh.calls[0]).toEqual({ method: 'POST', path: '/actions/workflows/auto-fix.yml/dispatches', body: { ref: 'main', inputs: { issue: '42' } } })
    expect(await github.latestRun('agent-watch.yml', 'success')).toEqual({ createdAt: '2026-11-17T00:07:00Z', conclusion: 'success', url: 'https://github.com/me/app/actions/runs/1' })
    expect(gh.calls[1].path).toBe('/actions/workflows/agent-watch.yml/runs?per_page=1&status=success')
  })

  it('GitHub に断られたら、理由つきで失敗する', async () => {
    const gh = fakeGitHub()
    await expect(createGitHub({ repo: 'me/app', token: 'wrong', fetch: gh.fetch }).ensureIssue(draft)).rejects.toThrow('HTTP 401')
  })
})

describe('知らせの文面', () => {
  it('判定なしの更新（定期の見張り）と、エージェントの新しい版は、読むだけの知らせ。修正の下書きには回さない（0.5.4）', () => {
    const update = changelogUpdateIssue({ name: 'OpenAI の変更履歴', url: 'https://example.com/c' }, 'Deprecated max_output_tokens')
    expect(update.title).toBe('［お知らせ］変更履歴の更新（判定なし）：OpenAI の変更履歴')
    expect(update.body).toContain('Deprecated max_output_tokens')
    expect(shouldAutoFix(update)).toBe(false)
    const agent = agentNewVersionIssue('Claude Code', '2.2.0', '2.1.9')
    expect(agent.title).toBe('［お知らせ］エージェントの新しい版：Claude Code')
    expect(agent.body).toContain('npm run agents:local')
    expect(shouldAutoFix(agent)).toBe(false)
  })

  it('見張りそのものの知らせ：定期実行の失敗・長いあいだ成功していない', () => {
    expect(runFailedIssue('api-changelog', 'changelog', 'https://example.com/run').title).toBe('［要対応］定期実行が失敗しました：api-changelog（変更履歴の確認）')
    expect(runFailedIssue('api-changelog', 'changelog', 'https://example.com/run').body).toContain('一時的な通信の失敗')
    const stale = staleIssue('api-changelog', '2026-11-15T00:07:00Z', 72, 'https://example.com/run')
    expect(stale.title).toBe('［要対応］定期実行が72時間以上、成功していません：api-changelog')
    expect(stale.body).toContain('2026-11-15T00:07:00Z')
  })

  it('変更履歴の更新の知らせには、出どころ・要約・増えた行が入る', () => {
    const issue = changelogIssue({ id: 'openai', name: 'OpenAI の変更履歴', url: 'https://example.com/c' }, { relevant: true, summary: 'max_output_tokens が非推奨になった', affected: ['src/providers/openai.ts'], deadline: '2027-03-01' }, 'Deprecated max_output_tokens')
    expect(issue.title).toBe('［自動修正］API の変更：OpenAI の変更履歴：max_output_tokens が非推奨になった')
    expect(issue.body).toContain('https://example.com/c')
    expect(issue.body).toContain('2027-03-01')
    expect(issue.body).toContain('Deprecated max_output_tokens')
    expect(issue.labels).toContain(LABELS.fix)
  })
})
