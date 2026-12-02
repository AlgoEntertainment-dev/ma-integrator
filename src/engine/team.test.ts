import { describe, expect, it } from 'vitest'
import { createAgentParser } from './agents'
import { MAX_TASK_IMAGES, parsePlan, parseReview, plannedImages } from './plan'
import { agentBrief, agentImageNote, planInstruction, reviewImagesNote } from './prompts'
import { cardText, gapText, hasAbility, needGaps, normalizeNeed, seatCard, teamText } from './team'
import { seat } from './testUtil'
import type { Seat } from './types'

const codex: Seat = { id: 'cx', name: '実装係', providerId: 'agent', modelId: 'codex', role: '画面を作る' }
const agy: Seat = { id: 'ag', name: '画像係', providerId: 'agent', modelId: 'antigravity' }
const claude: Seat = { id: 'cc', name: '検証係', providerId: 'agent', modelId: 'claude' }
const writer = seat('w', '執筆係', '文章を書く')

describe('部下の名刺', () => {
  it('チャットの席：会社・モデル・使える道具（画像・文書と表・記憶・Web 検索・MCP）・役割', () => {
    const card = seatCard(writer, { vendor: 'OpenAI', model: 'GPT-5', imageModel: 'gpt-image-1', imagePriceUsd: 0.04, docs: true, memory: true, web: true, mcp: ['github'] })
    expect(card).toMatchObject({
      kind: 'chat',
      vendor: 'OpenAI',
      model: 'GPT-5',
      abilities: ['image', 'docs', 'web', 'memory', 'mcp:github'],
      image: { via: 'tool', billing: 'approval', model: 'gpt-image-1', priceUsd: 0.04 },
      role: '文章を書く',
    })
    const text = cardText(card)
    expect(text).toContain('- 「執筆係」 OpenAI・GPT-5')
    expect(text).toContain('種類：チャット')
    expect(text).toContain('画像の生成（gpt-image-1。1枚ごとに人が承認）・文書と表・記憶・Web 検索・MCP（github）')
    // 記憶は、needs には書けない
    expect(text).toContain('needs に書ける機能：image, docs, web, mcp:github')
    expect(text).toContain('役割：文章を書く')
  })

  it('道具の無いチャットの席は「なし」。needs に書ける機能も無い', () => {
    const text = cardText(seatCard(seat('x', '相談係')))
    expect(text).toContain('使える道具：なし')
    expect(text).toContain('needs に書ける機能：（なし。文章で返す作業だけ）')
    expect(text).toContain('役割：（指定なし）')
  })

  it('エージェント：ファイルを変えられる。Codex は契約の枠で画像を作れる。agy（画像の道具を使わなかった）と Claude Code は、画像を載せない', () => {
    expect(seatCard(codex)).toMatchObject({ kind: 'agent', agentKind: 'codex', abilities: ['files', 'image'], image: { via: 'agent', billing: 'subscription' }, role: '画面を作る' })
    const ag = seatCard(agy, { imagePriceUsd: 0.16 })
    expect(ag.abilities).toEqual(['files'])
    expect(ag.image).toBeUndefined()
    expect(cardText(ag)).not.toContain('自前の機能')
    const cc = seatCard(claude)
    expect(cc.abilities).toEqual(['files'])
    expect(cc.image).toBeUndefined()
    expect(cardText(seatCard(codex))).toContain('自前の機能：画像を作れる（ChatGPT の契約の枠の中')
    expect(cardText(cc)).not.toContain('自前の機能')
  })

  it('チームの決まり：同時に進める数・予算・別の会社のレビュー', () => {
    const text = teamText({ parallel: 2, budgetUsd: 1, crossReview: true })
    expect(text).toContain('2つまで同時に進みます')
    expect(text).toContain('1.00 ドル')
    expect(text).toContain('別の会社のモデルが、変更を見直します')
    expect(teamText({ parallel: 1, budgetUsd: 0.5, crossReview: false })).toContain('1つずつ順に進みます')
  })

  it('計画の指示：兼任でも同じ名刺の形。needs と、持っている作業者にだけ割り振る決まりが入る', () => {
    const text = planInstruction([seatCard(writer)], [], { parallel: 1, budgetUsd: 1, crossReview: false })
    expect(text).toContain('- 「執筆係」 ')
    expect(text).toContain('needs')
    expect(text).toContain('チームの決まり')
  })
})

describe('要る機能（needs）', () => {
  it('言い換えや大文字を、決まった名前に直す。MCP はサーバーの名前を残す', () => {
    expect(normalizeNeed(' Files ')).toBe('files')
    expect(normalizeNeed('画像')).toBe('image')
    expect(normalizeNeed('table')).toBe('docs')
    expect(normalizeNeed('web_search')).toBe('web')
    expect(normalizeNeed('MCP:GitHub')).toBe('mcp:GitHub')
    expect(normalizeNeed('mcp:')).toBeUndefined()
    expect(normalizeNeed('')).toBeUndefined()
  })

  it('MCP は、名前の大文字・小文字を区別せずに突き合わせる', () => {
    const card = seatCard(writer, { mcp: ['github'] })
    expect(hasAbility(card, 'mcp:GitHub')).toBe(true)
    expect(hasAbility(card, 'mcp:slack')).toBe(false)
    expect(hasAbility(undefined, 'files')).toBe(false)
  })

  it('足りない機能を、作業ごとに出す。チームの誰も持っていない機能は、分けて出す', () => {
    const cards = [seatCard(writer), seatCard(codex)]
    const gaps = needGaps(
      [
        { id: 't1', seatId: 'w', needs: ['image', 'mcp:slack'] },
        { id: 't2', seatId: 'cx', needs: ['files'] },
      ],
      cards,
    )
    expect(gaps).toEqual([{ taskId: 't1', seatName: '執筆係', missing: ['image', 'mcp:slack'], nobody: ['mcp:slack'] }])
    const text = gapText(gaps)
    expect(text).toContain('t1：担当の「執筆係」は、image, mcp:slack を持っていません。')
    expect(text).toContain('image を持っている作業者に、割り振り直してください。')
    expect(text).toContain('mcp:slack は、チームの誰も持っていません。')
  })

  it('計画の needs と images を読む。images は needs に image があるときだけ数え、上限で切る', () => {
    const json = JSON.stringify({
      tasks: [
        { id: 't1', seat: '執筆係', instruction: 'ロゴを作る', doneCriteria: ['a', 'b', 'c'], dependsOn: [], needs: ['画像', 'IMAGE', 'docs'], images: 30 },
        { id: 't2', seat: '執筆係', instruction: '文を書く', doneCriteria: ['a', 'b', 'c'], dependsOn: [], needs: [], images: 2 },
      ],
    })
    const r = parsePlan(json, [writer])
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.tasks[0].needs).toEqual(['image', 'docs'])
    expect(plannedImages(r.plan.tasks[0])).toBe(MAX_TASK_IMAGES)
    expect(plannedImages(r.plan.tasks[1])).toBe(0)
    expect(plannedImages({ needs: ['image'] })).toBe(1)
  })
})

describe('画像と確認', () => {
  const pass = (evidence: string) => `{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":false,"evidence":"${evidence}"}],"issues":[],"summary":"s"}`

  it('画像を見られない確認では、「人が確かめる」と書いた条件は、不合格にしない（人が確かめる印を付ける）', () => {
    const r = parseReview(pass('人が確かめる：ロゴの色'), 2, 'normal', true)
    expect(r?.criteria?.[1]).toMatchObject({ met: true, human: true })
    expect(r?.pass).toBe(true)
    // 画像を見られる確認では、その書き方でも、満たしていない扱い
    const strict = parseReview(pass('人が確かめる：ロゴの色'), 2, 'normal', false)
    expect(strict?.criteria?.[1].human).toBeUndefined()
    expect(strict?.pass).toBe(false)
  })

  it('確認に添える文：見られるなら画像の名前と「画像の中身を根拠に」、見られないなら「人が確かめる」を使う', () => {
    expect(reviewImagesNote(['logo.png'], true)).toContain('logo.png')
    expect(reviewImagesNote(['logo.png'], false)).toContain('人が確かめる')
    // 0.6.14：向きごとの絵は「その向きから見た形として、つじつまが合うか」で見る（左右対称なら、左と右がほぼ同じでよい）
    expect(reviewImagesNote(['left.png', 'right.png'], true)).toContain('左右対称の物は、左と右がほぼ同じ')
    expect(reviewImagesNote([], true)).toBe('')
  })

  it('エージェントへの指示書：マネージャーの下で働くこと・条件ごとの根拠。画像は、要る作業でだけ、images/ に置かせる', () => {
    const task = { id: 't1', seatId: 'cx', instruction: 'ページを作る', doneCriteria: '- a\n- b\n- c', dependsOn: [] }
    const without = agentBrief(task, [], '', 'codex', 0, { crossReview: true })
    expect(without).toContain('マネージャーの下で働く作業者')
    expect(without).toContain('完成の条件ごとに、何をしたかと、その根拠')
    expect(without).toContain('別の会社のモデルも見直します')
    expect(without).toContain(agentImageNote(0))
    // レビューをしない設定では、別の会社の見直しのことは書かない。マネージャーの確認の無い実行では、立場も書かない
    expect(agentBrief(task, [], '', 'codex', 0, { crossReview: false })).not.toContain('別の会社')
    expect(agentBrief(task, [], '', 'codex')).not.toContain('マネージャーの下で働く')
    const withImages = agentBrief(task, [], '', 'codex', 2, { crossReview: true })
    expect(withImages).toContain(agentImageNote(2))
    expect(agentImageNote(2)).toContain('images/')
    // agy には、画像の道具の名前を書く（書かないと、スクリプトで描こうとして断られた）
    expect(agentImageNote(1, 'antigravity')).toContain('generate_image')
    expect(agentImageNote(1, 'codex')).not.toContain('generate_image')
    // 0.6.14：アプリの画像の道具（中継）で作る作業には「画像を作る道具は、使わないでください」と書かない（Codex が 1 枚も作らずに終えた）
    const gen = { tools: [{ kind: 'image', label: 'Gemini', maxCount: 4, unitUsd: 0.04 }], capUsd: 0.2 }
    const viaApp = agentBrief(task, [], '', 'codex', 0, { crossReview: true }, { access: { gen } as never })
    expect(viaApp).toContain('app_gen__image_generate）で作ってください')
    expect(viaApp).not.toContain('画像を作る道具（画像の生成）は、使わないでください')
  })

  it('0.6.14：分からない数を作らない・最終報告に書くことを全体の条件にしない', () => {
    const task = { id: 't1', seatId: 'cx', instruction: 'ページを作る', doneCriteria: '- a\n- b\n- c', dependsOn: [] }
    expect(agentBrief(task, [], '', 'codex', 0, { crossReview: true })).toContain('分からない数を、推測や 0 で埋めない')
    const text = planInstruction([seatCard(seat('w', '作業者'))], [], { parallel: 1, budgetUsd: 1, crossReview: false })
    expect(text).toContain('最終報告に書くこと（使った費用・クレジット・時間など）は、overallCriteria にも doneCriteria にも書かず')
  })

  it('agy の generate_image の呼び出しを、1回ずつ数える（始まりと終わりで2回届いても1回）', () => {
    const p = createAgentParser('antigravity')
    const call = (i: number, state: string) =>
      `{"event":"step_update","step_update":{"conversation_id":"c","step_index":${i},"state":"${state}","step_type":"tool","tool_name":"generate_image","tool_info":{"name":"generate_image","parameters":{"Prompt":"logo"}}}}`
    p.push(call(1, 'ACTIVE'))
    p.push(call(1, 'DONE'))
    p.push(call(2, 'ACTIVE'))
    expect(p.summary().images).toBe(2)
  })
})
