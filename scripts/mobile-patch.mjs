// スマホ版の Android のプロジェクトに、署名と、通知の設定を足す（CI が、`tauri android init` のあとに動かす）。
//   node scripts/mobile-patch.mjs android
// 読む環境変数（どれも、GitHub の秘密情報から渡す。値は、記録に出さない）：
//   ANDROID_KEY_BASE64 … 署名用の鍵のファイル（.jks）を base64 にしたもの
//   ANDROID_KEY_PASSWORD ／ ANDROID_KEY_ALIAS
//   GOOGLE_SERVICES_JSON … Firebase の設定ファイル（google-services.json）の中身
// 署名用の鍵が無ければ、署名なしのまま（作れることだけを確かめる）。通知の設定が無ければ、通知なしのまま。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addAndroidSigning, addGoogleServicesClasspath, applyGoogleServices, keystoreProperties } from './lib/mobile-patch.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const android = join(root, 'mobile', 'src-tauri', 'gen', 'android')
const edit = (file, change) => writeFileSync(file, change(readFileSync(file, 'utf8')))

if (process.argv[2] !== 'android') {
  console.error('使い方: node scripts/mobile-patch.mjs android')
  process.exit(2)
}
if (!existsSync(join(android, 'app', 'build.gradle.kts'))) {
  console.error('Android のプロジェクトがありません。先に「npm run mobile -- android init --ci」を動かしてください。')
  process.exit(1)
}

try {
  const { ANDROID_KEY_BASE64, ANDROID_KEY_PASSWORD, ANDROID_KEY_ALIAS, GOOGLE_SERVICES_JSON } = process.env
  if (ANDROID_KEY_BASE64 && ANDROID_KEY_PASSWORD && ANDROID_KEY_ALIAS) {
    const storeFile = join(android, 'upload-keystore.jks')
    writeFileSync(storeFile, Buffer.from(ANDROID_KEY_BASE64, 'base64'))
    writeFileSync(join(android, 'keystore.properties'), keystoreProperties({ password: ANDROID_KEY_PASSWORD, keyAlias: ANDROID_KEY_ALIAS, storeFile: storeFile.replace(/\\/g, '/') }))
    edit(join(android, 'app', 'build.gradle.kts'), addAndroidSigning)
    console.log('署名の設定を足しました。')
  } else {
    console.log('署名用の鍵が登録されていないので、署名なしで作ります（配るには、署名が要ります）。')
  }
  if (GOOGLE_SERVICES_JSON) {
    JSON.parse(GOOGLE_SERVICES_JSON)
    writeFileSync(join(android, 'app', 'google-services.json'), GOOGLE_SERVICES_JSON)
    edit(join(android, 'build.gradle.kts'), addGoogleServicesClasspath)
    edit(join(android, 'app', 'build.gradle.kts'), applyGoogleServices)
    console.log('通知（FCM）の設定を足しました。')
  } else {
    console.log('通知（FCM）の設定が登録されていないので、通知なしで作ります。')
  }
} catch (err) {
  // 秘密の値が、エラーの文面に混ざらないように、種類だけを出す
  console.error('設定を足せませんでした：' + (err instanceof SyntaxError ? 'GOOGLE_SERVICES_JSON が、JSON として読めません' : String(err instanceof Error ? err.message : err)))
  process.exit(1)
}
