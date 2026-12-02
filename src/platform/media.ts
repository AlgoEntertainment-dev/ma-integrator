// 作ったもの（画像・3D・動画）の、小さい写しと、確認に渡す絵を作る（エンジンの窓と、画面の窓で使う）。
// - 画像：長いほうの辺を 768px までに縮めた JPEG。SVG も、白の上に描いて JPEG にする
// - 3D（glb・Tripo P2 の四角い面の FBX）：4つの向き（前・右・後ろ・上から斜め）から描いて、2×2 に並べた JPEG（確認する AI が、形と色を見られるように）
// - 動画：4つの時点（1割・3.5割・6割・8.5割）の絵を、2×2 に並べた JPEG
// どれも、作れない環境（WebGL が無いなど）では、例外を投げる（呼ぶ側は、写し無しで続ける）

import { parseModel } from './model3d'

const TILE = 384

export function base64Bytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function jpegDataUrl(canvas: HTMLCanvasElement | OffscreenCanvas): Promise<string> {
  const blob = canvas instanceof OffscreenCanvas ? await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 }) : await new Promise<Blob>((ok, ng) => canvas.toBlob((b) => (b ? ok(b) : ng(new Error('canvas_unavailable'))), 'image/jpeg', 0.8))
  const out = new Uint8Array(await blob.arrayBuffer())
  let text = ''
  for (let i = 0; i < out.length; i += 0x8000) text += String.fromCharCode(...out.subarray(i, i + 0x8000))
  return `data:image/jpeg;base64,${btoa(text)}`
}

/** SVG は、createImageBitmap で読めないことがあるので、img で読む（中の外部の読み込みは、img では動かない） */
async function svgImage(bytes: Uint8Array): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/svg+xml' }))
  try {
    const img = new Image()
    img.decoding = 'async'
    await new Promise<void>((ok, ng) => {
      img.onload = () => ok()
      img.onerror = () => ng(new Error('svg_unreadable'))
      img.src = url
    })
    return img
  } finally {
    // 描き終わるまで要るので、少し待ってから捨てる
    setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }
}

/** 画像の小さい写し（長いほうの辺を 768px までに縮めた JPEG の data URL） */
export async function thumbnail(base64: string, mime: string, maxSide = 768): Promise<string> {
  const bytes = base64Bytes(base64)
  const source: ImageBitmap | HTMLImageElement = mime === 'image/svg+xml' ? await svgImage(bytes) : await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }))
  const w = source.width || maxSide
  const h = source.height || maxSide
  // SVG は、どの大きさでもきれいに描けるので、maxSide に合わせる。ほかは、縮めるだけ
  const scale = mime === 'image/svg+xml' ? maxSide / Math.max(w, h) : Math.min(1, maxSide / Math.max(w, h))
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas_unavailable')
  // 透けている画像は、白の上に描く（JPEG には、透けが無い）
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  if ('close' in source) source.close()
  return jpegDataUrl(canvas)
}

/** 2×2 に並べる台紙 */
function grid(): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } {
  const canvas = new OffscreenCanvas(TILE * 2, TILE * 2)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas_unavailable')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  return { canvas, ctx }
}

function label(ctx: OffscreenCanvasRenderingContext2D, i: number, text: string): void {
  ctx.font = '16px sans-serif'
  ctx.fillStyle = 'rgba(0,0,0,0.65)'
  ctx.fillText(text, (i % 2) * TILE + 8, Math.floor(i / 2) * TILE + 22)
}

/** 3D（glb か、Tripo P2 の四角い面の FBX）を、4つの向きから描いて、2×2 に並べた JPEG の data URL にする */
export async function modelViews(base64: string): Promise<string> {
  const THREE = await import('three')
  const model = await parseModel(base64Bytes(base64))
  const canvas = document.createElement('canvas')
  canvas.width = TILE
  canvas.height = TILE
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
  try {
    renderer.setSize(TILE, TILE, false)
    renderer.setClearColor(0xf2f2f2, 1)
    const scene = new THREE.Scene()
    scene.add(new THREE.HemisphereLight(0xffffff, 0x666666, 2.2))
    const sun = new THREE.DirectionalLight(0xffffff, 1.6)
    sun.position.set(3, 5, 4)
    scene.add(sun)
    // 大きさと位置をそろえる（真ん中に置いて、いちばん長い辺を 2 にする）
    const box = new THREE.Box3().setFromObject(model)
    const size = box.getSize(new THREE.Vector3())
    const center = box.getCenter(new THREE.Vector3())
    const scale = 2 / Math.max(size.x, size.y, size.z, 1e-6)
    model.position.sub(center.multiplyScalar(scale))
    model.scale.setScalar(scale)
    scene.add(model)
    const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 100)
    const views: [string, [number, number, number]][] = [
      ['前', [0, 0.4, 4.2]],
      ['右', [4.2, 0.4, 0]],
      ['後ろ', [0, 0.4, -4.2]],
      ['上から斜め', [2.6, 3.2, 2.6]],
    ]
    const { canvas: sheet, ctx } = grid()
    views.forEach(([name, [x, y, z]], i) => {
      camera.position.set(x, y, z)
      camera.lookAt(0, 0, 0)
      renderer.render(scene, camera)
      ctx.drawImage(canvas, (i % 2) * TILE, Math.floor(i / 2) * TILE, TILE, TILE)
      label(ctx, i, name)
    })
    return await jpegDataUrl(sheet)
  } finally {
    renderer.dispose()
    renderer.forceContextLoss()
  }
}

/** 動画の4つの時点の絵を、2×2 に並べた JPEG の data URL にする */
export async function videoFrames(base64: string, mime: string): Promise<string> {
  const url = URL.createObjectURL(new Blob([base64Bytes(base64) as BlobPart], { type: mime }))
  const video = document.createElement('video')
  video.muted = true
  video.preload = 'auto'
  video.playsInline = true
  const once = (event: string): Promise<void> =>
    new Promise((ok, ng) => {
      const timer = setTimeout(() => ng(new Error('video_timeout')), 20_000)
      video.addEventListener(
        event,
        () => {
          clearTimeout(timer)
          ok()
        },
        { once: true },
      )
      video.addEventListener(
        'error',
        () => {
          clearTimeout(timer)
          ng(new Error('video_unreadable'))
        },
        { once: true },
      )
    })
  try {
    const loaded = once('loadeddata')
    video.src = url
    await loaded
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1
    const { canvas, ctx } = grid()
    const points = [0.1, 0.35, 0.6, 0.85]
    for (const [i, p] of points.entries()) {
      const seeked = once('seeked')
      video.currentTime = duration * p
      await seeked
      const vw = video.videoWidth || TILE
      const vh = video.videoHeight || TILE
      const s = Math.min(TILE / vw, TILE / vh)
      const w = vw * s
      const h = vh * s
      ctx.drawImage(video, (i % 2) * TILE + (TILE - w) / 2, Math.floor(i / 2) * TILE + (TILE - h) / 2, w, h)
      label(ctx, i, `${(duration * p).toFixed(1)}秒`)
    }
    return await jpegDataUrl(canvas)
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}
