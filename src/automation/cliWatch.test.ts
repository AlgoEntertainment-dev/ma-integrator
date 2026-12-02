import { describe, expect, it } from 'vitest'
import { CLI_KINDS, CLI_SOURCES, TOOL_SOURCES, applyCliWatch, changelogLines, cliTargets, cliVersionUrl, diffTools, missingFlags, readCliVersion, readToolNames, type CliWatchState } from './cliWatch'
import { cliFlagsIssue, cliToolsIssue, shouldAutoFix } from './issues'

// 0.5.1：新しく足したエージェントの、軽い見張り（版・--help の旗・道具の一覧）。通信もプロセスの起動もしない

const EMPTY: CliWatchState = { clis: {}, tools: {} }

describe('新しいエージェントの版', () => {
  it('npm の dist-tags・インストーラーの中の版・変更履歴のいちばん上の版を読む', () => {
    expect(readCliVersion(CLI_SOURCES.opencode.version, '{"latest":"2.3.2","beta":"0.0.0-beta-1"}')).toBe('2.3.2')
    expect(cliVersionUrl(CLI_SOURCES.deepseek.version)).toBe('https://registry.npmjs.org/-/package/@deepseek-ai/dsh/dist-tags')
    const installer = 'DOWNLOAD_URL="https://downloads.cursor.com/lab/2026.11.17-f532c45/${OS}/${ARCH}/agent-cli-package.tar.gz"'
    expect(readCliVersion(CLI_SOURCES.cursor.version, installer)).toBe('2026.11.17-f532c45')
    expect(readCliVersion(CLI_SOURCES.grok.version, '1.0.89\n')).toBe('1.0.89')
    expect(readCliVersion(CLI_SOURCES.muse.version, '# Changelog\n## 1.4.18\n### Fixes\n## 1.4.17\n')).toBe('1.4.18')
    expect(() => readCliVersion(CLI_SOURCES.grok.version, '<html>oops</html>')).toThrow()
    expect(() => readCliVersion(CLI_SOURCES.opencode.version, 'not json')).toThrow()
  })

  it('確かめるのは、初めて・新しい版・週に1回の定期だけ', () => {
    const fetched = { opencode: { version: '2.3.2' }, muse: { error: 'HTTP 500' } }
    expect(cliTargets(EMPTY, fetched)).toEqual([{ kind: 'opencode', version: '2.3.2' }])
    const seen: CliWatchState = { clis: { opencode: { failures: 0, version: '2.3.2', checked: { version: '2.3.2', at: 't', verdict: 'ok' } }, muse: { failures: 0, version: '1.4.18' } }, tools: {} }
    expect(cliTargets(seen, fetched)).toEqual([])
    expect(cliTargets(seen, fetched, true)).toEqual([
      { kind: 'opencode', version: '2.3.2' },
      { kind: 'muse', version: '1.4.18' },
    ])
  })
})

describe('アプリが渡す旗が、--help にあるか', () => {
  it('アプリが渡している旗だけを見る（Rust の build_args と同じもの）', () => {
    expect(CLI_SOURCES.muse.help[0].flags).toContain('--contributor-mode')
    expect(CLI_SOURCES.deepseek.help.map((h) => h.args)).toEqual([['--help'], ['headless', '--help']])
    expect(CLI_SOURCES.opencode.help[0].flags).toContain('--standalone')
    for (const kind of CLI_KINDS) for (const h of CLI_SOURCES[kind].help) for (const f of h.flags) expect(f, kind).toMatch(/^--[a-z][a-z-]+$/)
  })

  it('旗の一部だけが合っても、あるとは見なさない', () => {
    const help = '  --json            write events\n  --session-id <id> adopt\n  --approval-policy-x  odd\n'
    expect(missingFlags(help, ['--json', '--session-id', '--approval-policy', '--session'])).toEqual(['--approval-policy', '--session'])
  })
})

describe('道具の一覧の見比べ', () => {
  it('公式の表から、道具の名前を拾う', () => {
    const claude = '| Tool | Description |\n| --- | --- |\n| `Bash` | Executes shell commands. See `Read` |\n| `WebFetch` | Fetches |\n'
    expect(readToolNames('claude', claude)).toEqual(['Bash', 'WebFetch'])
    const dsh = '| `@deepseek-ai/dsh-mcp-resources` | `list_mcp_resources`, `read_mcp_resource` | `ctx.tools` | x | - | - |\n| `@deepseek-ai/dsh-tool-web` | `web_fetch`, `web_search` | y | z | - | - |\n'
    expect(readToolNames('deepseek', dsh)).toEqual(['list_mcp_resources', 'read_mcp_resource', 'web_fetch', 'web_search'])
    expect(TOOL_SOURCES.opencode).toBeUndefined()
  })

  it('初めて見たときは、知らせない。増えた名前・消えた名前を知らせる', () => {
    expect(diffTools(undefined, ['a'])).toEqual({ added: [], removed: [] })
    expect(diffTools({ names: ['a', 'b'], at: 't' }, ['a', 'c'])).toEqual({ added: ['c'], removed: ['b'] })
    // 取れなかった（空）ときは、前の一覧を消さない
    const kept = applyCliWatch({ clis: {}, tools: { claude: { names: ['Bash'], at: 't' } } }, {}, [], { claude: [] }, 'now')
    expect(kept.state.tools.claude?.names).toEqual(['Bash'])
  })

  it('記録して、知らせることを決める（版・旗・道具）', () => {
    const before: CliWatchState = { clis: { grok: { failures: 0, version: '1.0.88', checked: { version: '1.0.88', at: 't', verdict: 'ok' } } }, tools: { deepseek: { names: ['web_fetch'], at: 't' } } }
    const { state, events } = applyCliWatch(
      before,
      { grok: { version: '1.0.89' }, muse: { error: 'HTTP 404' } },
      [{ kind: 'grok', version: '1.0.89', verdict: 'broken', missing: ['--disable-web-search'] }],
      { deepseek: ['web_fetch', 'browser_use'] },
      'now',
    )
    expect(events).toEqual([
      { kind: 'version', cli: 'grok', from: '1.0.88', to: '1.0.89' },
      { kind: 'check', result: { kind: 'grok', version: '1.0.89', verdict: 'broken', missing: ['--disable-web-search'] }, firstFailure: true },
      { kind: 'tools', tool: 'deepseek', added: ['browser_use'], removed: [] },
    ])
    expect(state.clis.grok?.checked).toEqual({ version: '1.0.89', at: 'now', verdict: 'broken', missing: ['--disable-web-search'] })
    expect(state.clis.muse).toMatchObject({ failures: 1, lastError: 'HTTP 404' })
    expect(state.tools.deepseek?.names).toEqual(['web_fetch', 'browser_use'])
  })
})

describe('知らせ（知らせるだけ。直さない）', () => {
  it('新しい道具：名前・変更履歴の行・「止める一覧に足すか、人が判断してください」。修正のプルリクエストは作らない', () => {
    const notes = changelogLines('## 0.2.3\n- Added browser_use tool for web automation\n- Fixed typo\n', ['browser_use', '0.2.3'])
    expect(notes).toContain('browser_use')
    const draft = cliToolsIssue('DeepSeek Harness', TOOL_SOURCES.deepseek!.url, ['browser_use'], [], notes)
    expect(draft.body).toContain('止める一覧に足すか、人が判断してください')
    expect(draft.body).toContain('`browser_use`')
    expect(draft.body).toContain('Added browser_use tool')
    expect(shouldAutoFix(draft)).toBe(false)
    const flags = cliFlagsIssue('Grok Build', '1.0.89', ['--disable-web-search'])
    expect(flags.body).toContain('`--disable-web-search`')
    expect(shouldAutoFix(flags)).toBe(false)
  })
})
