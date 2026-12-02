import { useEffect, useState } from 'react'
import { largeSize, type LargeFile } from '../engine'
import { agentTools, ignoreLargeFiles, setLargeLimit } from '../app/client'
import { t } from '../i18n'
import { fmtError } from './format'

// 0.6.4（A）：大きいので git に入れていないファイル（差分の画面・取り込みの前と後）と、その上限の設定

/** 「名前（大きさ）」の並び */
const listed = (files: LargeFile[]): string => files.map((f) => t.large.item(f.path, largeSize(f.size))).join(t.common.comma)

/** 差分の画面と、取り込む前：git に入れていない（作業用のコピーに残っている。取り込むときに写す） */
export function LargeFilesNote({ files }: { files: LargeFile[] | undefined }) {
  if (!files?.length) return null
  return (
    <div className="warning large-files" role="note">
      <strong>{t.large.title}</strong>
      <div className="small">{listed(files)}</div>
      <div className="small muted">{t.large.before}</div>
    </div>
  )
}

/** 取り込んだあと：作業場所へ写したもの。.gitignore に足すかは、人がボタンで決める */
export function LargeFilesMerged({ convId, files }: { convId: string; files: LargeFile[] | undefined }) {
  const [added, setAdded] = useState<string[] | null>(null)
  const [error, setError] = useState('')
  if (!files?.length) return null
  const copied = files.filter((f) => f.copiedTo)
  const failed = files.filter((f) => !f.copiedTo)
  return (
    <div className="large-files small" role="note">
      <div>
        <strong>{t.large.title}</strong> {t.large.after(copied.map((f) => t.large.item(f.copiedTo!, largeSize(f.size))).join(t.common.comma))}
      </div>
      {failed.length > 0 && <div className="error-text">{t.large.failed(failed.map((f) => f.path).join(t.common.comma))}</div>}
      {copied.length > 0 &&
        (added === null ? (
          <div className="plan-actions">
            <span>{t.large.ignoreAsk}</span>
            <button
              onClick={() => {
                setError('')
                ignoreLargeFiles(convId, copied.map((f) => f.copiedTo!)).then(setAdded, (err) => setError(fmtError(String(err))))
              }}
            >
              {t.large.ignore}
            </button>
          </div>
        ) : (
          <div className="muted">{added.length > 0 ? t.large.ignored(added.join(t.common.comma)) : t.large.ignoredNone}</div>
        ))}
      {error && <div className="error-text">{error}</div>}
    </div>
  )
}

/** 設定：これより大きいファイルは、git に入れない（MB） */
export function LargeLimitSetting() {
  const [mb, setMb] = useState<number | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    void agentTools().then((loaded) => setMb(loaded?.largeFileMb ?? null))
  }, [])
  if (mb === null) return null
  return (
    <div className="large-limit">
      <label className="check-row">
        {t.large.limitLabel}
        <input
          type="number"
          min={1}
          max={95}
          value={mb}
          style={{ width: '5em' }}
          onChange={(e) => setMb(Number(e.target.value) || 1)}
          onBlur={() => {
            setError('')
            setLargeLimit(mb).then(
              (view) => view?.largeFileMb && setMb(view.largeFileMb),
              (err) => setError(fmtError(String(err))),
            )
          }}
        />
        MB
      </label>
      <p className="small muted">{t.large.limitHint}</p>
      {error && <div className="error-text small">{error}</div>}
    </div>
  )
}
