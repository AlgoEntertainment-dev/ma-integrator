import { lazy, Suspense, useState } from 'react'
import { genModelKey, genModelsOf, GEN_KINDS, imageModelKey, imageModelsOf, IMAGE_QUALITIES, IMAGE_SIZES, type GenModel, type ImageQuality, type ImageSize } from '../catalog'
import type { Entry } from '../engine'
import { t } from '../i18n'
import { closeImage, imageViewKey, openImage, saveFile, updateSettings, useApp } from '../app/client'
import { currentGenModel } from '../app/generators'
import { currentImageModel, type GeneratedImage } from '../app/images'
import { fmtCost } from './format'

// 画像の画面の部品：発言の中の画像（と、曲・3D・動画）、大きく見る画面（保存できる）、設定。

const ModelViewer = lazy(() => import('./ModelViewer').then((m) => ({ default: m.ModelViewer })))

const MEDIA_KIND: Record<NonNullable<GeneratedImage['media']>, string> = { audio: 'music', model: '3d', video: 'video' }
const kindWord = (image: GeneratedImage): string => (image.media ? (t.gen.kind[MEDIA_KIND[image.media]] ?? '') : '')

const captionOf = (image: GeneratedImage): string =>
  image.media
    ? t.gen.caption(image.model, image.seconds !== undefined ? t.gen.seconds(image.seconds) : '', fmtCost(image.costUsd, image.estimated))
    : t.images.caption(image.model, image.size ? t.images.size[image.size] : '', image.quality ? t.images.quality[image.quality] : '', fmtCost(image.costUsd, image.estimated))

const MEDIA_ICON: Record<NonNullable<GeneratedImage['media']>, string> = { audio: '♪', model: '◆', video: '▶' }

/** 発言の中の画像（その発言の中で、AI が作ったもの）。小さい写しを出す。押すと、大きく開く */
export function EntryImages({ entry }: { entry: Entry }) {
  const convId = useApp((s) => s.currentId)
  const images = useApp((s) => s.conversations.find((c) => c.id === s.currentId)?.images)
  const mine = (images ?? []).filter((i) => i.entryId === entry.id)
  if (!convId || mine.length === 0) return null
  return (
    <div className="entry-images">
      {mine.map((image) => (
        <figure key={image.id} className="entry-image">
          <button type="button" className="image-thumb" title={image.media ? t.gen.open : t.images.open} onClick={() => openImage(convId, image.id)}>
            {image.thumb ? (
              <img src={image.thumb} alt={image.media ? t.gen.alt(kindWord(image), image.prompt.slice(0, 80)) : t.images.alt(image.prompt.slice(0, 80))} />
            ) : (
              <span className="muted media-badge">
                {image.media ? `${MEDIA_ICON[image.media]} ` : ''}
                {image.id}
              </span>
            )}
          </button>
          <figcaption className="small muted">
            {image.id}{t.common.dot}{captionOf(image)}
          </figcaption>
        </figure>
      ))}
    </div>
  )
}

const dataUrlBytes = (dataUrl: string): { bytes: Uint8Array; mime: string } => {
  const [head, body] = dataUrl.split(',')
  const binary = atob(body ?? '')
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return { bytes, mime: /^data:([^;]+)/.exec(head)?.[1] ?? 'image/png' }
}

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'model/gltf-binary': 'glb',
  'model/x-fbx': 'fbx',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
}

/** 画像（と、曲・3D・動画）を、大きく見る画面。元のものが届くまでは、小さい写しを見せる。ファイルに保存できる */
export function ImageViewer() {
  const open = useApp((s) => s.imageOpen)
  const image = useApp((s) => (open ? s.conversations.find((c) => c.id === open.convId)?.images?.find((i) => i.id === open.imageId) : undefined))
  const full = useApp((s) => (open ? s.imageViews[imageViewKey(open.convId, open.imageId)] : undefined))
  const [note, setNote] = useState('')
  if (!open || !image) return null
  const src = full ?? (image.media ? undefined : image.thumb)
  const save = (): void => {
    if (!full) return
    const { bytes, mime } = dataUrlBytes(full)
    void saveFile(`${image.id}.${EXT[mime] ?? 'png'}`, bytes, mime).then(
      (path) => {
        if (path !== null) setNote(path ? t.images.saved(path) : t.docs.exportedDownload)
      },
      () => setNote(t.docs.exportFailed),
    )
  }
  const alt = image.media ? t.gen.alt(kindWord(image), image.prompt.slice(0, 80)) : t.images.alt(image.prompt.slice(0, 80))
  const stage = (): React.ReactNode => {
    if (image.media === 'audio') return full ? <audio controls src={full} aria-label={alt} /> : <span className="muted">{t.gen.loading}</span>
    if (image.media === 'video') return full ? <video controls src={full} aria-label={alt} /> : image.thumb ? <img src={image.thumb} alt={alt} /> : <span className="muted">{t.gen.loading}</span>
    if (image.media === 'model')
      return full ? (
        <Suspense fallback={<span className="muted">{t.gen.loading}</span>}>
          <ModelViewer src={full} />
        </Suspense>
      ) : image.thumb ? (
        <img src={image.thumb} alt={alt} />
      ) : (
        <span className="muted">{t.gen.loading}</span>
      )
    return src ? <img src={src} alt={alt} /> : <span className="muted">{t.images.loading}</span>
  }
  return (
    <div className="overlay" onClick={closeImage}>
      <div className="dialog image-dialog" role="dialog" aria-modal="true" aria-label={image.media ? t.gen.open : t.images.open} onClick={(e) => e.stopPropagation()}>
        <div className="image-stage">{stage()}</div>
        {!full && <div className="small muted">{image.media ? t.gen.loading : t.images.loading}</div>}
        <p className="image-prompt small">{image.prompt}</p>
        {image.media && <p className="small muted">{t.gen.humanCheck}</p>}
        {image.text && (
          <details className="small">
            <summary>{t.gen.lyrics}</summary>
            <pre className="lyrics">{image.text}</pre>
          </details>
        )}
        <div className="small muted">
          {image.id}{t.common.dot}{captionOf(image)}
        </div>
        <div className="memory-foot">
          {note && (
            <span className="small muted" role="status">
              {note}
            </span>
          )}
          <span className="spacer" />
          <button type="button" disabled={!full} onClick={save}>
            {t.images.save}
          </button>
          <button type="button" className="primary" onClick={closeImage}>
            {t.images.close}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 設定：使うモデル（1枚あたりの値段つき）と、品質・大きさの既定 */
export function ImageSettings() {
  const catalog = useApp((s) => s.catalog)
  const settings = useApp((s) => s.settings)
  const keys = useApp((s) => s.keys)
  const models = imageModelsOf(catalog)
  const ready = (providerId: string): boolean => !keys.locked && keys.ready[providerId] === true
  const current = currentImageModel(catalog, settings, ready)
  const prices = (model: (typeof models)[number]): string =>
    IMAGE_QUALITIES.filter((q) => model.qualities[q])
      .map((q) => `${t.images.quality[q].split(/[（(]/)[0].trim()} ${fmtCost(model.qualities[q]!.price)}`)
      .join(t.common.slash)
  return (
    <>
      <h3>{t.images.title}</h3>
      <p className="small muted">{t.images.intro}</p>
      <label className="key-row">
        <span>{t.images.model}</span>
        <select value={settings.imageModel ?? ''} onChange={(e) => updateSettings({ imageModel: e.target.value })}>
          <option value="">{t.images.modelAuto}</option>
          {models.map((m) => (
            <option key={imageModelKey(m)} value={imageModelKey(m)}>
              {m.label}{t.common.paren(t.images.vendor[m.providerId] ?? m.providerId)}{ready(m.providerId) ? '' : t.images.modelNoKey}
            </option>
          ))}
        </select>
        <span className="small muted">{current ? `${current.label}${t.common.colon}${t.images.priceList(prices(current))}` : t.images.noModel}</span>
      </label>
      {current?.license && <p className="small muted">{t.gen.previewLicense(current.license)}</p>}
      <label className="key-row">
        <span>{t.images.defaultQuality}</span>
        <select value={settings.imageQuality ?? 'low'} onChange={(e) => updateSettings({ imageQuality: e.target.value as ImageQuality })}>
          {IMAGE_QUALITIES.map((q) => (
            <option key={q} value={q}>
              {t.images.quality[q]}
            </option>
          ))}
        </select>
      </label>
      <label className="key-row">
        <span>{t.images.defaultSize}</span>
        <select value={settings.imageSize ?? 'square'} onChange={(e) => updateSettings({ imageSize: e.target.value as ImageSize })}>
          {IMAGE_SIZES.map((s) => (
            <option key={s} value={s}>
              {t.images.size[s]}
            </option>
          ))}
        </select>
      </label>
    </>
  )
}

/** 値段と長さの1行（1回 0.04 ドル ・ 長さ 約30秒 など） */
export const genPriceText = (m: GenModel): string =>
  [m.per === 'second' ? t.gen.perSecond(fmtCost(m.price)) : t.gen.perCall(fmtCost(m.price)), m.seconds ? t.gen.rangeLength(m.seconds.min, m.seconds.max) : m.fixedSeconds ? t.gen.fixedLength(m.fixedSeconds) : '']
    .filter(Boolean)
    .join(t.common.dot)

/** 設定：音楽・3D・動画の、種類ごとに使うモデル（値段と、使ってよい範囲つき） */
export function GenSettings() {
  const catalog = useApp((s) => s.catalog)
  const settings = useApp((s) => s.settings)
  const keys = useApp((s) => s.keys)
  const ready = (providerId: string): boolean => !keys.locked && keys.ready[providerId] === true
  return (
    <>
      <h3>{t.gen.title}</h3>
      <p className="small muted">{t.gen.intro}</p>
      {GEN_KINDS.map((kind) => {
        const models = genModelsOf(catalog, kind)
        const current = currentGenModel(catalog, settings, kind, ready)
        return (
          <div key={kind}>
            <label className="key-row">
              <span>{t.gen.model(t.gen.kind[kind])}</span>
              <select value={settings.genModels?.[kind] ?? ''} onChange={(e) => updateSettings({ genModels: { ...settings.genModels, [kind]: e.target.value } })}>
                <option value="">{t.gen.modelAuto}</option>
                {models.map((m) => (
                  <option key={genModelKey(m)} value={genModelKey(m)}>
                    {m.label}{t.common.paren(t.gen.vendor[m.providerId] ?? m.providerId)}{ready(m.providerId) ? '' : t.gen.modelNoKey}
                  </option>
                ))}
              </select>
              <span className="small muted">{current ? `${current.label}${t.common.colon}${genPriceText(current)}` : t.gen.noModel[kind]}</span>
            </label>
            {current && <p className="small muted">{t.gen.previewLicense(current.license)}</p>}
          </div>
        )
      })}
    </>
  )
}
