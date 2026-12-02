import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { SUBAGENT_SWITCH, validCommand } from '../../src/bench/config.ts'
import { resolveProgram, runCommand, safeEnv } from './proc.mjs'

const dir = join(tmpdir(), `maic-bench-proc-${process.pid}`)
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'ok.js'), "console.log('ok'); console.error('note')\n")
writeFileSync(join(dir, 'fail.js'), "console.log('about to fail'); process.exit(3)\n")
writeFileSync(join(dir, 'slow.js'), 'setTimeout(() => {}, 60000)\n')
writeFileSync(join(dir, 'env.js'), "console.log(JSON.stringify(Object.keys(process.env).filter((k) => /KEY|TOKEN|MAIC|ANTHROPIC|OPENAI/i.test(k))))\n")
writeFileSync(join(dir, 'args.js'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('採点とテストのコマンドを動かす', () => {
  it('シェルを通さずに、そのまま起動する。合否は、終了コードで決まる', async () => {
    const ok = await runCommand('node ok.js', dir, 30)
    expect(ok).toMatchObject({ command: 'node ok.js', passed: true, exitCode: 0, timedOut: false })
    expect(ok.output).toContain('ok')
    expect(ok.output).toContain('note')
    expect(await runCommand('node fail.js', dir, 30)).toMatchObject({ passed: false, exitCode: 3, timedOut: false, output: 'about to fail' })
    // 引数は、空白で区切って、そのまま渡る（シェルの展開は、起きない）
    expect(JSON.parse((await runCommand('node args.js a=1 --flag x,y', dir, 30)).output)).toEqual(['a=1', '--flag', 'x,y'])
  })

  it('シェルの記号を含むコマンドは、動かさない', async () => {
    for (const command of ['node ok.js && node fail.js', 'node ok.js | cat', 'node ok.js > out.txt', 'node ok.js; node fail.js', 'node $(whoami)', 'node `id`', 'node "ok.js"', 'node ok.js ..']) {
      expect(validCommand(command), command).toBe(false)
      expect(await runCommand(command, dir, 30), command).toMatchObject({ passed: false, exitCode: null, output: 'agent_bad_command' })
    }
    // 場所で指定したプログラムと、見つからないプログラムも、動かさない
    expect(resolveProgram('../evil')).toBeNull()
    expect(resolveProgram('/bin/sh')).toBeNull()
    expect(await runCommand('no-such-program-for-bench x', dir, 30)).toMatchObject({ passed: false, output: 'command_not_found' })
    expect(resolveProgram('git')).not.toBeNull()
    expect(await runCommand('node ok.js', join(dir, 'missing'), 30)).toMatchObject({ passed: false, output: 'folder_not_found' })
  })

  it('時間の上限を過ぎたら、止める', async () => {
    const started = Date.now()
    const slow = await runCommand('node slow.js', dir, 1)
    expect(slow).toMatchObject({ passed: false, timedOut: true })
    expect(Date.now() - started).toBeLessThan(20_000)
  })

  it('API キーなどの秘密の環境変数は、渡さない', async () => {
    const names = ['MAIC_KEY_OPENAI', 'ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'MY_SERVICE_TOKEN', 'AWS_SECRET_ACCESS_KEY']
    const before = Object.fromEntries(names.map((name) => [name, process.env[name]]))
    try {
      for (const name of names) process.env[name] = 'sk-test-0000000000000000000000000000'
      expect(Object.keys(safeEnv()).filter((name) => names.includes(name))).toEqual([])
      // PATH などの、ふつうの環境変数は、渡る
      expect(Object.keys(safeEnv()).some((name) => name.toUpperCase() === 'PATH')).toBe(true)
      const seen = await runCommand('node env.js', dir, 30)
      expect(seen.passed).toBe(true)
      expect(JSON.parse(seen.output).filter((name) => names.includes(name))).toEqual([])
      expect(seen.output).not.toContain('sk-test')
    } finally {
      for (const name of names) {
        if (before[name] === undefined) delete process.env[name]
        else process.env[name] = before[name]
      }
    }
  })
})

describe('Rust 側との、そろい', () => {
  it('下請け（サブエージェント）を止められるツールの表は、Rust 側（subagent_switch）と同じ。止める指定も、Rust 側にある', () => {
    const rust = readFileSync(fileURLToPath(new URL('../../crates/core/src/agents.rs', import.meta.url)), 'utf8')
    const body = /pub fn subagent_switch\(kind: AgentKind\) -> bool \{\s*matches!\(kind, ([^)]+)\)/.exec(rust)?.[1] ?? ''
    const switchable = body.split('|').map((part) => part.trim().replace('AgentKind::', '').toLowerCase()).sort()
    expect(switchable).toEqual(Object.keys(SUBAGENT_SWITCH).filter((kind) => SUBAGENT_SWITCH[kind]).sort())
    expect(rust).toContain('args.push(s("Agent"));')
    expect(rust).toContain('s("agents.enabled=false")')
    // 確認を全部飛ばす指定は、どこにも無い
    expect(rust).not.toMatch(/dangerously-skip-permissions|--yolo|danger-full-access"/)
  })
})
