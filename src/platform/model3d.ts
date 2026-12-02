import type { Object3D } from 'three'

// 3Dモデルのファイル（glb か、バイナリの FBX）を、three.js の場面の部品にする。
// FBX は、Tripo P2 の四角い面のモデル（quad を選ぶと FBX で届く）。どちらかは、中身の先頭で見分ける。

const FBX_MAGIC = 'Kaydara FBX Binary  '

/** 中身が、バイナリの FBX か */
export function isFbx(bytes: Uint8Array): boolean {
  if (bytes.length < FBX_MAGIC.length) return false
  for (let i = 0; i < FBX_MAGIC.length; i++) if (bytes[i] !== FBX_MAGIC.charCodeAt(i)) return false
  return true
}

/** モデルを読む（three.js と読み込みの部品は、使うときにだけ読み込む） */
export async function parseModel(bytes: Uint8Array): Promise<Object3D> {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  if (isFbx(bytes)) {
    const { FBXLoader } = await import('three/examples/jsm/loaders/FBXLoader.js')
    return new FBXLoader().parse(buffer, '')
  }
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js')
  return (await new GLTFLoader().parseAsync(buffer, '')).scene
}
