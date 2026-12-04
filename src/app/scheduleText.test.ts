import { describe, expect, it } from 'vitest'
import { parseScheduleText } from './scheduleText'

// 0.6.65：入力欄の文から、決まった時間の予定を読み取る

const ALL = [0, 1, 2, 3, 4, 5, 6]

describe('0.6.65：文から予定を読む（日本語）', () => {
  it('毎朝・毎日・平日・毎週・時刻の言い方', () => {
    expect(parseScheduleText('毎朝9時に main の CI を見て')).toEqual({ times: ['09:00'], days: ALL, text: 'main の CI を見て' })
    expect(parseScheduleText('毎朝 CI を見て')).toEqual({ times: ['08:00'], days: ALL, text: 'CI を見て' })
    expect(parseScheduleText('平日の18時半に、今日の変更をまとめて')).toEqual({ times: ['18:30'], days: [1, 2, 3, 4, 5], text: '今日の変更をまとめて' })
    expect(parseScheduleText('毎週月・木曜の午後3時に依存の更新を確かめて')).toEqual({ times: ['15:00'], days: [1, 4], text: '依存の更新を確かめて' })
    expect(parseScheduleText('毎日 21:15 と 7:05 にログを見て')).toEqual({ times: ['07:05', '21:15'], days: ALL, text: 'ログを見て' })
    expect(parseScheduleText('毎晩 テストを回して')).toEqual({ times: ['21:00'], days: ALL, text: 'テストを回して' })
    expect(parseScheduleText('土日の夜9時に週のまとめを書いて')).toEqual({ times: ['21:00'], days: [0, 6], text: '週のまとめを書いて' })
  })

  it('N時間ごと：始めの時刻が無ければ 0 時から', () => {
    expect(parseScheduleText('3時間ごとに Issue を見て')?.times).toEqual(['00:00', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00'])
    expect(parseScheduleText('平日 9時から 4時間おきに PR を見て')).toMatchObject({ times: ['09:00', '13:00', '17:00', '21:00'], days: [1, 2, 3, 4, 5] })
  })

  it('くり返しの言葉が無い・時刻が分からない・依頼が残らないときは、読まない', () => {
    expect(parseScheduleText('9時に会議があるので、資料を作って')).toBeUndefined()
    expect(parseScheduleText('毎日 CI を見て')).toBeUndefined()
    expect(parseScheduleText('毎朝9時')).toBeUndefined()
    expect(parseScheduleText('25時に毎日')).toBeUndefined()
    expect(parseScheduleText('')).toBeUndefined()
  })
})

describe('0.6.65：文から予定を読む（英語）', () => {
  it('every day at 9am / every weekday at 6:30pm / every Monday and Thursday / every 6 hours', () => {
    expect(parseScheduleText('every day at 9am check the CI on main')).toEqual({ times: ['09:00'], days: ALL, text: 'check the CI on main' })
    expect(parseScheduleText('Summarize today’s changes every weekday at 6:30 pm')).toEqual({ times: ['18:30'], days: [1, 2, 3, 4, 5], text: 'Summarize today’s changes' })
    expect(parseScheduleText('every Monday and Thursday at 15 update the deps')).toEqual({ times: ['15:00'], days: [1, 4], text: 'update the deps' })
    expect(parseScheduleText('every 6 hours look at new issues')?.times).toEqual(['00:00', '06:00', '12:00', '18:00'])
    expect(parseScheduleText('every morning run the tests')).toEqual({ times: ['08:00'], days: ALL, text: 'run the tests' })
    expect(parseScheduleText('meet at 9 and fix the bug')).toBeUndefined()
  })
})
