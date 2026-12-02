import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'

import { parseModel } from '../platform/model3d'

// 3Dモデル（glb か、Tripo P2 の四角い面の FBX）を、ドラッグで回して見る部品。three.js は、開いたときにだけ読み込む

export function ModelViewer({ src }: { src: string }) {
  const host = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const el = host.current
    if (!el) return
    let disposed = false
    let cleanup = (): void => {}
    void (async () => {
      try {
        const THREE = await import('three')
        const { OrbitControls } = await import('three/examples/jsm/controls/OrbitControls.js')
        const base64 = src.slice(src.indexOf(',') + 1)
        const binary = atob(base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        const model = await parseModel(bytes)
        if (disposed) return
        const width = el.clientWidth || 480
        const height = Math.round(width * 0.75)
        const renderer = new THREE.WebGLRenderer({ antialias: true })
        renderer.setPixelRatio(window.devicePixelRatio)
        renderer.setSize(width, height)
        renderer.setClearColor(0xf2f2f2, 1)
        el.appendChild(renderer.domElement)
        const scene = new THREE.Scene()
        scene.add(new THREE.HemisphereLight(0xffffff, 0x666666, 2.2))
        const sun = new THREE.DirectionalLight(0xffffff, 1.6)
        sun.position.set(3, 5, 4)
        scene.add(sun)
        const box = new THREE.Box3().setFromObject(model)
        const size = box.getSize(new THREE.Vector3())
        const center = box.getCenter(new THREE.Vector3())
        const scale = 2 / Math.max(size.x, size.y, size.z, 1e-6)
        model.position.sub(center.multiplyScalar(scale))
        model.scale.setScalar(scale)
        scene.add(model)
        const camera = new THREE.PerspectiveCamera(35, width / height, 0.01, 100)
        camera.position.set(2.6, 1.8, 3.4)
        const controls = new OrbitControls(camera, renderer.domElement)
        controls.enableDamping = true
        let frame = 0
        const tick = (): void => {
          controls.update()
          renderer.render(scene, camera)
          frame = requestAnimationFrame(tick)
        }
        tick()
        cleanup = () => {
          cancelAnimationFrame(frame)
          controls.dispose()
          renderer.dispose()
          renderer.domElement.remove()
        }
      } catch {
        if (!disposed) setFailed(true)
      }
    })()
    return () => {
      disposed = true
      cleanup()
    }
  }, [src])
  return (
    <div className="model-viewer">
      <div ref={host} className="model-stage" aria-label={t.gen.viewer} />
      {failed ? <div className="small warning">{t.gen.viewerFailed}</div> : <div className="small muted">{t.gen.viewer}</div>}
    </div>
  )
}
