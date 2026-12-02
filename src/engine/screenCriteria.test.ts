import { describe, expect, it } from 'vitest'
import { deferScreenCriteria, isScreenCriterion, parseReview, PLAY_CHECK_MARK } from './plan'
import { planInstruction } from './prompts'

// 0.6.0（ISSUES 238）：画面で確かめる条件は、ファイルを読むだけの確認では判定しない

describe('画面で確かめる条件', () => {
  it('ブラウザ・コンソール・見た目の条件を見分ける（動かして確かめる条件そのものは数えない）', () => {
    for (const c of ['index.html をブラウザで開いたとき、スコアが黄色', 'DevTools のコンソールにエラーが無い', '画面上でボールが跳ねる', '見た目が崩れていない', 'console にエラーが出ない'])
      expect(isScreenCriterion(c)).toBe(true)
    for (const c of ['index.html の fillStyle が #ffd700', 'npm test が通る', 'スコアの ctx.font に bold が含まれる', `${PLAY_CHECK_MARK}ブラウザで開くと動く`]) expect(isScreenCriterion(c)).toBe(false)
  })

  it('動かして確かめられなかった確認では、画面の条件を人に回し、それだけでは不合格にしない', () => {
    const criteria = ['ブラウザで開いたとき、スコアが黄色', 'fillStyle が黄色', 'テストが通る']
    const raw = JSON.stringify({ criteria: [{ index: 1, met: false, evidence: 'ブラウザを開いていない' }, { index: 2, met: true, evidence: 'index.html:409' }, { index: 3, met: true, evidence: '通った' }], issues: [], summary: '' })
    const review = parseReview(raw, 3)!
    expect(review.pass).toBe(false)
    const deferred = deferScreenCriteria(review, criteria, 'normal', '動かして確かめていません')
    expect(deferred.pass).toBe(true)
    expect(deferred.criteria![0]).toMatchObject({ met: true, human: true })
    expect(deferred.criteria![0].evidence).toContain('動かして確かめていません')
    // ほかの条件が満たされていなければ、いままでどおり不合格
    const other = parseReview(JSON.stringify({ criteria: [{ index: 1, met: false, evidence: 'x' }, { index: 2, met: false, evidence: '白のまま' }, { index: 3, met: true, evidence: 'ok' }], issues: [] }), 3)!
    expect(deferScreenCriteria(other, criteria, 'normal', 'x').pass).toBe(false)
    // 重大な問題があれば、不合格のまま
    const issue = parseReview(JSON.stringify({ criteria: [{ index: 1, met: false, evidence: 'x' }, { index: 2, met: true, evidence: 'ok' }, { index: 3, met: true, evidence: 'ok' }], issues: [{ severity: 'major', note: '壊れている' }] }), 3)!
    expect(deferScreenCriteria(issue, criteria, 'normal', 'x').pass).toBe(false)
  })

  it('計画の指示：画面で確かめることは、完成の条件ではなく、動かして確かめること（playChecks）に書かせる', () => {
    const text = planInstruction([{ name: '作業者', role: '' }] as never, [])
    expect(text).toContain('doneCriteria と overallCriteria に書かず、playChecks に書いてください')
  })
})
