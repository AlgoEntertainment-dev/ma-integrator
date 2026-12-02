import type { AgentProbeResult, ProbeEvent } from './agentWatch'
import type { AgentChangeJudgement, ChangeJudgement, TermsJudgement } from './judge'
import type { IssueDraft } from './github'
import type { NewsItem } from './news'

// 知らせ（GitHub の Issue）の文面。件名が、同じ知らせを見分ける鍵になる（同じ件名なら、新しく作らずに更新する）。
// 件名の先頭の印：［要対応］＝人の作業が要る ／ ［自動修正］＝修正の下書き（プルリクエスト）を自動で作る ／ ［お知らせ］＝読むだけでよい
//               ［判断が要る］＝方針の判断が要る（提供の終了・名前の変更・規約や契約の条件の変更）。自動では、直さない

/**
 * ラベル。auto-fix が付いた知らせは、修正のプルリクエストを自動で作る。
 * needs-decision（人の判断が要る）・terms（規約）・news（ニュース）が付いた知らせは、自動では直さない（shouldAutoFix）
 */
export const LABELS = {
  fix: 'auto-fix',
  apiChange: 'api-change',
  monitor: 'monitoring',
  keys: 'probe-keys',
  decision: 'needs-decision',
  agent: 'agent-cli',
  terms: 'terms',
  news: 'news',
} as const

/** 「人の判断が要る」知らせの、件名の先頭の印 */
export const DECISION_PREFIX = '［判断が要る］'

/**
 * その知らせから、修正のプルリクエストを自動で作ってよいか。見張りのスクリプトは、必ずここを通してから、修正のワークフローを起動する。
 * 人の判断が要るもの・規約・ニュースは、auto-fix のラベルが（間違って）付いていても、自動では直さない
 */
export function shouldAutoFix(draft: Pick<IssueDraft, 'title' | 'labels'>): boolean {
  if (!draft.labels.includes(LABELS.fix)) return false
  if (draft.title.startsWith(DECISION_PREFIX)) return false
  return ![LABELS.decision, LABELS.terms, LABELS.news].some((label) => draft.labels.includes(label))
}

const code = (text: string): string => `\`\`\`\n${text.replace(/```/g, "'''").slice(0, 3000)}\n\`\`\``

/** 修正の下書きを作るときの、共通の手がかり */
const FIX_HINT = [
  '## 修正の手がかり',
  '- 各社向けのリクエストの組み立てと、応答の読み取りは `src/providers/` にある（接続先ごとに1ファイル。「OpenAI 互換」は `openaiCompatible.ts` と `providers/openai-compatible.json`）。',
  '- 動作確認は、アプリと同じコードで呼んでいる（`src/automation/probe.ts`）。ここで失敗するものは、アプリでも失敗する。',
  '- 直したら、その接続先のテスト（`src/providers/*.test.ts`）に、今回の失敗を再現するテストを足すこと。',
].join('\n')

/** エージェントの修正の下書きを作るときの、手がかり */
const AGENT_FIX_HINT = [
  '## 修正の手がかり',
  '- エージェントに渡す引数は、Rust 側の `crates/core/src/agents.rs` の `build_args` が、決まった形で組み立てる（テストは `crates/core/src/agents_tests.rs`）。',
  '- エージェントの出力（1行ずつの JSON）の読み取りは、`src/engine/agents.ts` の `createAgentParser`（テストは `src/engine/agents.test.ts`）。',
  '- 動作確認は、アプリと同じ道筋（`run_agent`）で起動し、アプリと同じ読み取り方で読んでいる。ここで失敗するものは、アプリでも失敗する。',
  '- 確認を全部飛ばす指定は、足さない。キーや環境変数の扱い・囲い（sandbox）の既定・同意の確認は、変えない（変える必要があるなら、人が直す）。',
].join('\n')

const shortSummary = (text: string): string => text.replace(/\s+/g, ' ').slice(0, 60)

/** エージェントの変更履歴に、このアプリに関係する更新があった（直せば済むもの／人の判断が要るもの） */
export function agentChangeIssue(source: { name: string; url: string }, judgement: AgentChangeJudgement, added: string): IssueDraft {
  const fix = judgement.verdict === 'needs_fix'
  return {
    title: `${fix ? '［自動修正］' : DECISION_PREFIX}エージェントの変更：${source.name}：${shortSummary(judgement.summary)}`,
    labels: fix ? [LABELS.fix, LABELS.agent] : [LABELS.decision, LABELS.agent],
    body: [
      fix
        ? `エージェントの変更履歴（${source.name}）に、このアプリが渡している引数か、読んでいる出力の形に関係する更新がありました（AI による判定）。`
        : `エージェントの変更履歴（${source.name}）に、**人の判断が要る**更新がありました（AI による判定）。提供の終了・名前の変更・ログインや契約の条件の変更などは、自動では直しません。`,
      '',
      `- 出どころ：${source.url}`,
      `- 何が変わったか：${judgement.summary}`,
      judgement.affected.length > 0 ? `- 関係するところ：${judgement.affected.map((a) => `\`${a}\``).join('、')}` : '- 関係するところ：（特定できず）',
      judgement.deadline ? `- 期限：${judgement.deadline}` : '',
      '',
      '## 前回の確認から増えた行',
      code(added),
      '',
      fix ? AGENT_FIX_HINT : '## すること\nこのアプリの対応（そのエージェントへの対応を続けるか、案内の文言を変えるか、など）を決めてください。決めたことは `DECISIONS.md` に書きます。',
      '',
      fix ? '修正が要らないと分かったとき（判定の誤り）は、プルリクエストは作らず、この知らせにそう書いて閉じてください。' : 'この知らせからは、修正のプルリクエストは作りません。読んで、対応を決めたら、閉じてください。',
    ]
      .filter((line) => line !== '')
      .join('\n'),
  }
}

/** 規約のページが変わった。コードには触らない。変わったところの要約を知らせる */
export function termsIssue(source: { name: string; url: string }, judgement: TermsJudgement, added: string, removed: string): IssueDraft {
  const decision = judgement.verdict === 'needs_decision'
  return {
    title: `${decision ? DECISION_PREFIX : '［お知らせ］'}規約の変更：${source.name}：${shortSummary(judgement.summary)}`,
    labels: decision ? [LABELS.decision, LABELS.terms] : [LABELS.terms],
    body: [
      decision
        ? `規約・利用条件のページ（${source.name}）が変わりました。このアプリが、そのエージェントを動かしてよいか・どう動かすかに、**関わるかもしれない**変更です。`
        : `規約・利用条件のページ（${source.name}）が変わりました。このアプリの使い方には、関わらない変更とみられます（AI による判定）。`,
      '',
      `- 出どころ：${source.url}`,
      '',
      '## 変わったところの要約',
      judgement.summary,
      ...judgement.points.map((point) => `- ${point}`),
      '',
      '## 増えた行',
      code(added || '（なし）'),
      '## 消えた行',
      code(removed || '（なし）'),
      '',
      '要約は AI が作ったものです。判断の前に、出どころのページを読んでください。',
      'この知らせからは、修正のプルリクエストは作りません（規約の変更では、コードを自動では変えません）。読んだら、閉じてください。',
    ].join('\n'),
  }
}

const checkMark = (value: 'ok' | 'fail'): string => (value === 'ok' ? '○' : '×')

/** エージェントの短い動作確認の失敗。前に通っていたもの（regression）だけ、修正の下書きに回す */
export function agentProbeIssue(name: string, result: AgentProbeResult, event: Extract<ProbeEvent, 'regression' | 'never_passed'>, passed?: string, notes?: string): IssueDraft {
  const fix = event === 'regression'
  return {
    title: fix ? `［自動修正］エージェントの動作確認の失敗：${name}` : `［要対応］エージェントの動作確認が、まだ1回も通っていません：${name}`,
    labels: fix ? [LABELS.fix, LABELS.agent] : [LABELS.agent, LABELS.monitor],
    body: [
      fix
        ? `${name} を、アプリと同じ引数で実際に動かす確認が、通らなくなりました（前は、版 ${passed ?? '不明'} で通っていました）。引数か、出力の形が、合わなくなった疑いがあります。`
        : `${name} を、アプリと同じ引数で実際に動かす確認が、通りませんでした。この見張りでは、まだ1回も通ったことが無いので、アプリのせいか、動かす環境（GitHub Actions）のせいかを、見分けられません。修正の下書きは、作りません。`,
      '',
      `- 確かめた版：\`${result.version}\``,
      result.checks ? `- 確認の結果：起動して最後まで動く ${checkMark(result.checks.launch)} ／ 出力を読み取る ${checkMark(result.checks.output)} ／ ファイルを書き換える ${checkMark(result.checks.edit)}` : '',
      result.reason ? `- 理由：${result.reason}` : '',
      '',
      '## 記録',
      code(result.detail ?? '（なし）'),
      notes ? `\n## 変更履歴のうち、この版に触れている行\n${code(notes)}` : '',
      '',
      fix ? AGENT_FIX_HINT : '## すること\n実行のログで、何が起きたかを確かめてください（`docs/setup/agent-watch.md` の「動作確認が通らないとき」）。次に通ると、この知らせは自動で閉じます。',
      '',
      fix ? 'この知らせから、修正のプルリクエストを自動で作ります。次の動作確認が通ると、この知らせは自動で閉じます。' : '',
    ]
      .filter((line) => line !== '')
      .join('\n'),
  }
}

/** エージェントの動作確認に使うキーが、使えない */
export function agentKeyIssue(name: string, keyEnv: string[], result?: AgentProbeResult): IssueDraft {
  return {
    title: `［要対応］確認用のキーが使えません：${name}`,
    labels: [LABELS.keys, LABELS.monitor],
    body: [
      `${name} の短い動作確認で、確認用のキーが断られました。キーが無効か、残高や利用上限が足りないか、キーで使うための設定が足りません。このあいだ、${name} は、実際に動かす確認ができません。`,
      '',
      `- 使うキー（GitHub の秘密情報）：${keyEnv.map((k) => `\`${k}\``).join(' か ')}`,
      result ? `- 確かめた版：\`${result.version}\`` : '',
      '',
      '## 記録',
      code(result?.detail ?? '（なし）'),
      '',
      '## すること',
      '1. 提供元の管理画面で、このキーの残高と利用上限を確かめる（足りなければ足す。キーが無効なら作り直す）。',
      '2. キーを作り直したときは、GitHub の「Settings → Secrets and variables → Actions」で、秘密情報を更新する。',
      '',
      '次の動作確認が通ると、この知らせは自動で閉じます。',
    ]
      .filter((line) => line !== '')
      .join('\n'),
  }
}

/** エージェントの動作確認を、していない（キーが無い・入れられなかった）。エージェントごとに1件で、版が変わっても同じ知らせを更新する */
export function agentSkippedIssue(name: string, version: string, reason: string): IssueDraft {
  return {
    title: `［お知らせ］エージェントの動作確認をしていません：${name}`,
    labels: [LABELS.agent, LABELS.monitor],
    body: [
      `${name} の版 \`${version}\` は、実際に動かす確認を、していません。`,
      '',
      `- 理由：${reason}`,
      '',
      '変更履歴の確認と、疑似エージェントでのテストは、行っています。実際に動かす確認もするには、`docs/setup/agent-watch.md` の「登録するもの」を見てください。',
      '動作確認が通ると、この知らせは自動で閉じます。',
    ].join('\n'),
  }
}

/** エージェントの新しい版を、続けて確かめられていない */
export function agentVersionIssue(sources: { name: string; url: string; error: string }[]): IssueDraft {
  return {
    title: '［要対応］エージェントの新しい版を確かめられません',
    labels: [LABELS.monitor, LABELS.agent],
    body: [
      '次のエージェントの、いちばん新しい版を、3回続けて取れませんでした。出どころの場所が変わったか、パッケージの名前が変わった疑いがあります。このあいだ、新しい版が出ても、気づけません。',
      '',
      ...sources.map((s) => `- ${s.name}：${s.url}（${s.error}）`),
      '',
      '## すること',
      '出どころ（`src/automation/agentWatch.ts` の `AGENT_SOURCES`）を、いまの正しい場所に直してください。パッケージやコマンドの名前が変わっていたら、アプリの側（`crates/core/src/agents.rs`）の対応も、人が決めます。',
    ].join('\n'),
  }
}

/** 新しく足したエージェント（OpenCode など）の道具の一覧が変わった。止める一覧に足すかは、人が決める（自動では直さない） */
export function cliToolsIssue(name: string, source: string, added: string[], removed: string[], notes?: string): IssueDraft {
  return {
    title: `${DECISION_PREFIX}エージェントの道具が変わりました：${name}`,
    labels: [LABELS.decision, LABELS.agent],
    body: [
      `${name} の公式の道具の一覧が、前に見たときから変わりました。新しい道具は、このアプリの止める一覧（作業者に使わせない道具）に、まだ入っていません。`,
      '',
      `- 出どころ：${source}`,
      added.length > 0 ? `- 増えた道具：${added.map((n) => `\`${n}\``).join('、')}` : '',
      removed.length > 0 ? `- 消えた道具：${removed.map((n) => `\`${n}\``).join('、')}` : '',
      notes ? `\n## 変更履歴のうち、新しい道具か、新しい版に触れている行\n${code(notes)}` : '',
      '',
      '## すること',
      '**止める一覧に足すか、人が判断してください。** ネットに出る・この PC の外に何かを送る・作業フォルダの外を変える道具は、足す候補です（`crates/core/src/agents.rs` の、そのエージェントの止める一覧）。',
      '足さないと決めたときも、理由を `DECISIONS.md` に書いてから、閉じてください。この知らせからは、修正のプルリクエストは作りません。',
    ]
      .filter((line) => line !== '')
      .join('\n'),
  }
}

/** 新しく足したエージェントの新しい版で、アプリが渡している旗が --help に見当たらない（引数が通らない疑い）。知らせるだけ */
export function cliFlagsIssue(name: string, version: string, missing: string[], reason?: string, notes?: string): IssueDraft {
  return {
    title: `［要対応］エージェントの引数が通らない疑い：${name}`,
    labels: [LABELS.agent, LABELS.monitor],
    body: [
      missing.length > 0
        ? `${name} の版 \`${version}\` の \`--help\` に、このアプリが渡している旗が見当たりません。その旗が無くなったか、名前が変わった疑いがあります。`
        : `${name} の版 \`${version}\` の \`--help\` を、確かめられませんでした。`,
      '',
      missing.length > 0 ? `- 見当たらない旗：${missing.map((f) => `\`${f}\``).join('、')}` : '',
      reason ? `- 理由：${reason}` : '',
      notes ? `\n## 変更履歴のうち、この版に触れている行\n${code(notes)}` : '',
      '',
      '## すること',
      '公式の文書と、その版の `--help` で確かめて、`crates/core/src/agents.rs` の `build_args` を直すかを、人が決めてください（確認を全部飛ばす指定は、足さない）。',
      'この知らせからは、修正のプルリクエストは作りません。次の版で通ると、この知らせは自動で閉じます。',
    ]
      .filter((line) => line !== '')
      .join('\n'),
  }
}

const NEWS_KINDS: Record<NewsItem['kind'], string> ={ end_of_service: '提供の終了', rename: '名前の変更', terms: '規約の変更', pricing: '料金の変更' }

/** 週に1回のニュースの検索で見つかった、提供の終了・名前の変更・規約や料金の変更。自動では、直さない */
export function newsIssue(subject: { name: string }, items: NewsItem[]): IssueDraft {
  return {
    title: `${DECISION_PREFIX}ニュース：${subject.name}：${shortSummary(items[0]?.title ?? '')}`,
    labels: [LABELS.decision, LABELS.news],
    body: [
      `週に1回のニュースの検索で、${subject.name} について、次のことが見つかりました（AI が Web を検索して、まとめたもの）。`,
      '',
      ...items.flatMap((item) =>
        [`### ${NEWS_KINDS[item.kind]}：${item.title}`, item.date ? `- 日付：${item.date}` : '', `- 内容：${item.summary}`, ...item.urls.map((url) => `- 出どころ：${url}`), ' '].filter((line) => line !== ''),
      ),
      'AI のまとめは、間違っていることがあります。判断の前に、出どころのページを読んでください。',
      'この知らせからは、修正のプルリクエストは作りません。読んで、対応を決めたら、閉じてください（同じ出どころの話は、もう一度は知らせません）。',
    ].join('\n'),
  }
}

/** 変更履歴に、このアプリに関係する更新があった */
export function changelogIssue(source: { id: string; name: string; url: string }, judgement: ChangeJudgement, added: string): IssueDraft {
  return {
    // 同じ変更履歴でも、内容が違えば別の知らせにする（要約の先頭で見分ける）
    title: `［自動修正］API の変更：${source.name}：${judgement.summary.replace(/\s+/g, ' ').slice(0, 60)}`,
    labels: [LABELS.fix, LABELS.apiChange],
    body: [
      `公式の変更履歴（${source.name}）に、このアプリの「各社向けのリクエストの組み立て」に関係する更新がありました（AI による判定）。`,
      '',
      `- 出どころ：${source.url}`,
      `- 何が変わったか：${judgement.summary}`,
      judgement.affected.length > 0 ? `- 関係するところ：${judgement.affected.map((a) => `\`${a}\``).join('、')}` : '- 関係するところ：（特定できず）',
      judgement.deadline ? `- 期限：${judgement.deadline}` : '',
      '',
      '## 前回の確認から増えた行',
      code(added),
      '',
      FIX_HINT,
      '',
      '修正が要らないと分かったとき（判定の誤り）は、プルリクエストは作らず、この知らせにそう書いて閉じてください。',
    ]
      .filter((line) => line !== '')
      .join('\n'),
  }
}

/** 変更履歴のページを、続けて取れていない */
export function changelogUnreachableIssue(sources: { name: string; url: string; error: string }[]): IssueDraft {
  return {
    title: '［要対応］公式の変更履歴を取れません',
    labels: [LABELS.monitor],
    body: [
      '次の変更履歴のページを、3回続けて取れませんでした。URL が変わったか、機械からの閲覧を断られています。このあいだ、そのページの更新は拾えません。',
      '',
      ...sources.map((s) => `- ${s.name}：${s.url}（${s.error}）`),
      '',
      '## すること',
      '`automation/config.json` の `changelogs` の URL を、いまの正しいページに直してください（取れないページは、一覧から外してもかまいません）。',
    ].join('\n'),
  }
}

/**
 * 変更履歴に更新があった（定期の見張りは、キーを使わないので、AI の判定なし）。読むだけの知らせ。修正の下書きには回さない。
 * 関係があるかは、人か、この PC の Claude Code が読んで決める（手で、判定つきの見張りを動かしてもよい）
 */
export function changelogUpdateIssue(source: { name: string; url: string }, added: string): IssueDraft {
  return {
    title: `［お知らせ］変更履歴の更新（判定なし）：${source.name}`,
    labels: [LABELS.apiChange],
    body: [
      `公式の変更履歴（${source.name}）に、更新がありました。定期の見張りは、お金のかかる AI の判定をしないので、関係があるかは、まだ分かりません。`,
      '',
      `- 出どころ：${source.url}`,
      '',
      '## 前回の確認から増えた行',
      code(added),
      '',
      '## すること',
      '- 読んで、このアプリの「各社向けのリクエストの組み立て」やエージェントの引数に関係があれば、直す（この PC の Claude Code に頼んでよい）。',
      '- AI に判定させたいときは、「Actions → api-changelog → Run workflow」で、手で動かす（判定のキーは、手で動かしたときだけ渡す）。',
      '',
      '関係が無ければ、この知らせは閉じてください。同じページに次の更新があると、この知らせに書き足します。',
    ].join('\n'),
  }
}

/** エージェントに新しい版が出た（定期の見張りは、キーを使う「実際に動かす確認」をしない）。この PC で確かめる */
export function agentNewVersionIssue(name: string, version: string, from?: string): IssueDraft {
  return {
    title: `［お知らせ］エージェントの新しい版：${name}`,
    labels: [LABELS.agent],
    body: [
      `${name} に、新しい版 ${version} が出ました${from ? `（前は ${from}）` : ''}。`,
      '',
      '定期の見張りは、お金のかかる「実際に動かす確認」をしません。実際に動かす確認は、この PC で、入れてあってログインしてあるエージェントだけを、契約の枠で行います：',
      '',
      '```',
      'npm run agents:local',
      '```',
      '',
      'この PC の Claude Code が、版の確認のときに動かします（エージェントを入れることも、ログインすることも、しません）。通ったら、この知らせは閉じてください。',
    ].join('\n'),
  }
}

/**
 * 見張り役の見張り（watchdog）が見る、定期実行。hours＝何時間、成功が無ければ知らせるか。stops＝止まっているあいだ、できなくなること。
 * 定期実行のワークフローを足したら、ここにも足す（テストで、足し忘れを確かめている）
 */
export const WATCHED_WORKFLOWS: { file: string; hours: number; stops: string }[] = [
  { file: 'api-changelog.yml', hours: 72, stops: '変更履歴と、規約のページの確認' },
  { file: 'agent-watch.yml', hours: 72, stops: 'エージェントの新しい版の検出と、軽い見張り（--help）' },
  // ニュースの検索（news-watch）は、0.5.4 から、手で動かすだけ（キーを使うので、定期では動かさない）
]

/** 定期実行の失敗を知らせるときの、手順の名前（ワークフローが watchdog.mjs failed に渡すもの） */
export const RUN_STEPS: Record<string, string> = {
  commit: 'リポジトリへの記録',
  changelog: '変更履歴の確認',
  detect: 'エージェントの新しい版の検出',
  probe: 'エージェントのテストと、実際に動かす確認',
  report: 'エージェントの確認の結果の、知らせと記録',
  news: 'ニュースの検索',
}

/** 定期実行が、長いあいだ成功していない */
export function staleIssue(workflow: string, lastSuccess: string | undefined, hours: number, runUrl?: string): IssueDraft {
  const stops = WATCHED_WORKFLOWS.find((w) => w.file === `${workflow}.yml`)?.stops ?? 'この定期実行の仕事'
  return {
    title: `［要対応］定期実行が${hours}時間以上、成功していません：${workflow}`,
    labels: [LABELS.monitor],
    body: [
      `\`${workflow}\` が、${hours}時間以上、成功していません。このあいだ、${stops}は止まっています。`,
      '',
      `- 最後に成功した時刻：${lastSuccess ?? '記録なし（まだ1回も成功していないか、記録が消えるほど前）'}`,
      runUrl ? `- いちばん新しい実行：${runUrl}` : '',
      '',
      '## すること',
      '1. 「Actions」で、失敗している実行のログを確かめる。',
      '2. 実行そのものが始まっていないときは、「Actions」でワークフローが無効になっていないか、GitHub Actions の利用枠が残っているかを確かめる。',
      '',
      '成功すると、この知らせは自動で閉じます。',
    ]
      .filter((line) => line !== '')
      .join('\n'),
  }
}

/** 定期実行が失敗した（ワークフローの最後の手順が呼ぶ） */
export function runFailedIssue(workflow: string, step: string, runUrl: string): IssueDraft {
  const what = RUN_STEPS
  return {
    title: `［要対応］定期実行が失敗しました：${workflow}（${what[step] ?? step}）`,
    labels: [LABELS.monitor],
    body: [
      `\`${workflow}\` の「${what[step] ?? step}」で失敗しました。`,
      '',
      `- 実行のログ：${runUrl}`,
      '',
      '## よくある原因',
      '- 一時的な通信の失敗。次の定期実行で直ることが多い。',
      '',
      '次の定期実行が成功すると、この知らせは自動で閉じます。',
    ].join('\n'),
  }
}
