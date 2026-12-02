// エンジンの起動のしかた、2通り（どちらも、1回の実行ごとに、その実行の作業フォルダだけを作業場所にして、起動する）：
//   疑似：同じ場所で動くコア＋モックの接続先＋疑似エージェント（本物の git は使う）。費用は、かからない
//   本物：サーバー版の実行ファイルを、画面なし（drive）で起動する。設定ファイル（TOML）は、ここで作る
import { writeFileSync } from 'node:fs'
import { createFakeEngine } from '../../src/bench/fakeEngine.ts'
import { serverToml } from '../../src/bench/serverToml.ts'
import { createGitFakeAgents } from './fake-agents.mjs'
import { openServerEngine } from './server-driver.mjs'

/**
 * 疑似のエンジンを起動する関数を作る。
 * respond は、疑似エージェントの台本。reply は、モックの接続先の返事の差し替え。onEngine は、テストが中をのぞくための口
 */
export function fakeEngineOpener(config, options = {}) {
  return async (spec, checkout, { dataDir }) => {
    const fake = createGitFakeAgents({
      dataDir,
      workspace: { name: checkout.workspace, path: checkout.path, ...(spec.task.publicTest ? { test: spec.task.publicTest } : {}) },
      respond: options.respond ? (job, context) => options.respond(job, { ...context, spec }) : undefined,
      // 本物と同じく、その組み合わせの書き手だけを、登録する
      kinds: [spec.arm.writer],
      ...(options.delayMs ? { delayMs: options.delayMs } : {}),
    })
    const engine = await createFakeEngine({
      backend: fake.backend,
      models: [spec.arm.manager, spec.arm.reviewer].filter(Boolean),
      prices: config.prices,
      ...(options.reply ? { reply: (call) => options.reply(call, spec) } : {}),
    })
    options.onEngine?.({ spec, engine, fake })
    return engine
  }
}

/** 本物のエンジン（サーバー版を、画面なしで起動する）を起動する関数を作る */
export function serverEngineOpener(config, options) {
  return async (spec, checkout, { dataDir }) => {
    // 設定ファイルは、エンジンのデータの置き場所の隣に置く（キーは、書かない）
    const tomlPath = `${dataDir}.toml`
    writeFileSync(tomlPath, serverToml({ spec, config, dataDir, checkout: checkout.path }))
    return openServerEngine({ serverBin: options.serverBin, tomlPath, log: options.log })
  }
}
