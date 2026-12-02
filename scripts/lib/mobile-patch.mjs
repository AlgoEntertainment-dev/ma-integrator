// スマホ版の Android のプロジェクト（`tauri android init` が作るファイル）に、署名と、通知（FCM）の設定を足す。
// 作られたファイルは、リポジトリには入れない（CI が、毎回作る）。だから、足すところは、ここで、毎回当てる。
// 足し方は、Tauri と、通知のプラグインの、公式の手順のとおり。もとのファイルの形が変わっていて、足す場所が見つからなければ、失敗で終わる。

/**
 * アプリの build.gradle.kts に、リリース用の署名の設定を足す。
 * 鍵の場所とパスワードは、`keystore.properties`（CI が、秘密情報から作る。リポジトリには入れない）から読む
 */
export function addAndroidSigning(gradle) {
  if (gradle.includes('signingConfigs')) return gradle
  let out = gradle
  if (!/^import java\.io\.FileInputStream/m.test(out)) out = `import java.io.FileInputStream\n${out}`
  if (!/^import java\.util\.Properties/m.test(out)) out = `import java.util.Properties\n${out}`
  const signing = [
    '    signingConfigs {',
    '        create("release") {',
    '            val keystorePropertiesFile = rootProject.file("keystore.properties")',
    '            val keystoreProperties = Properties()',
    '            if (keystorePropertiesFile.exists()) {',
    '                keystoreProperties.load(FileInputStream(keystorePropertiesFile))',
    '            }',
    '            keyAlias = keystoreProperties["keyAlias"] as String',
    '            keyPassword = keystoreProperties["password"] as String',
    '            storeFile = file(keystoreProperties["storeFile"] as String)',
    '            storePassword = keystoreProperties["password"] as String',
    '        }',
    '    }',
  ].join('\n')
  const android = /^android \{\s*$/m
  if (!android.test(out)) throw new Error('build.gradle.kts に「android {」が見つかりません（Tauri が作るファイルの形が、変わったようです）')
  out = out.replace(android, (line) => `${line}\n${signing}`)
  const release = /getByName\("release"\) \{\s*$/m
  if (!release.test(out)) throw new Error('build.gradle.kts に、リリース用の設定（getByName("release")）が見つかりません')
  return out.replace(release, (line) => `${line}\n            signingConfig = signingConfigs.getByName("release")`)
}

/** プロジェクトの build.gradle.kts に、Google のサービスの設定を読む部品を足す（通知に使う） */
export function addGoogleServicesClasspath(gradle) {
  if (gradle.includes('com.google.gms:google-services')) return gradle
  const dependencies = /buildscript \{[\s\S]*?dependencies \{\s*$/m
  if (dependencies.test(gradle)) return gradle.replace(dependencies, (block) => `${block}\n        classpath("com.google.gms:google-services:4.4.2")`)
  // buildscript が無い形：先頭に足す
  return `buildscript {\n    repositories {\n        google()\n        mavenCentral()\n    }\n    dependencies {\n        classpath("com.google.gms:google-services:4.4.2")\n    }\n}\n\n${gradle}`
}

/** アプリの build.gradle.kts の最後に、Google のサービスの設定を使う指定を足す */
export function applyGoogleServices(gradle) {
  if (gradle.includes('com.google.gms.google-services')) return gradle
  return `${gradle.trimEnd()}\n\napply(plugin = "com.google.gms.google-services")\n`
}

/** keystore.properties の中身（パスワードは、CI の秘密情報から受け取ったものを、そのまま書く。記録には出さない） */
export function keystoreProperties({ password, keyAlias, storeFile }) {
  for (const [name, value] of Object.entries({ password, keyAlias, storeFile })) {
    if (typeof value !== 'string' || !value || /[\r\n]/.test(value)) throw new Error(`${name} が、空か、改行を含んでいます`)
  }
  return `password=${password}\nkeyAlias=${keyAlias}\nstoreFile=${storeFile}\n`
}
