import { describe, expect, it } from 'vitest'
import { addAndroidSigning, addGoogleServicesClasspath, applyGoogleServices, keystoreProperties } from './lib/mobile-patch.mjs'

// `tauri android init` が作るファイルの、見本（形だけ）
const APP_GRADLE = `import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

android {
    compileSdk = 34
    namespace = "com.example.app"
    defaultConfig {
        applicationId = "com.example.app"
    }
    buildTypes {
        getByName("debug") {
            isDebuggable = true
        }
        getByName("release") {
            isMinifyEnabled = true
        }
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.6.1")
}
`

const ROOT_GRADLE = `buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:8.5.1")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
    }
}
`

describe('スマホ版の Android のプロジェクトに、設定を足す', () => {
  it('リリース用の署名の設定を足す。鍵の場所とパスワードは、keystore.properties から読む（ファイルには書かない）', () => {
    const out = addAndroidSigning(APP_GRADLE)
    expect(out).toContain('import java.io.FileInputStream')
    expect(out.match(/import java\.util\.Properties/g)).toHaveLength(1)
    expect(out).toMatch(/android \{\n {4}signingConfigs \{\n {8}create\("release"\)/)
    expect(out).toContain('rootProject.file("keystore.properties")')
    expect(out).toMatch(/getByName\("release"\) \{\n {12}signingConfig = signingConfigs\.getByName\("release"\)\n {12}isMinifyEnabled = true/)
    // デバッグ用の設定には、足さない
    expect(out).toMatch(/getByName\("debug"\) \{\n {12}isDebuggable = true/)
    // 2回当てても、増えない
    expect(addAndroidSigning(out)).toBe(out)
    // パスワードや鍵そのものは、このファイルには入らない
    expect(out).not.toMatch(/password\s*=\s*"/)
  })

  it('足す場所が見つからなければ、失敗にする（黙って、署名なしにしない）', () => {
    expect(() => addAndroidSigning('plugins {}\n')).toThrow('android {')
    expect(() => addAndroidSigning('android {\n}\n')).toThrow('getByName("release")')
  })

  it('通知（FCM）の設定：部品を足し、アプリの側で使う指定を足す', () => {
    const root = addGoogleServicesClasspath(ROOT_GRADLE)
    expect(root).toMatch(/dependencies \{\n {8}classpath\("com\.google\.gms:google-services:4\.4\.2"\)\n {8}classpath\("com\.android\.tools\.build:gradle/)
    expect(addGoogleServicesClasspath(root)).toBe(root)
    expect(addGoogleServicesClasspath('allprojects {}\n')).toMatch(/^buildscript \{[\s\S]*google-services:4\.4\.2[\s\S]*allprojects \{\}/)
    const app = applyGoogleServices(APP_GRADLE)
    expect(app.trimEnd().endsWith('apply(plugin = "com.google.gms.google-services")')).toBe(true)
    expect(applyGoogleServices(app)).toBe(app)
  })

  it('keystore.properties は、決まった3行だけ。空の値や、改行を含む値は、断る', () => {
    expect(keystoreProperties({ password: 'p', keyAlias: 'upload', storeFile: '/x/upload-keystore.jks' })).toBe('password=p\nkeyAlias=upload\nstoreFile=/x/upload-keystore.jks\n')
    expect(() => keystoreProperties({ password: '', keyAlias: 'a', storeFile: 'f' })).toThrow()
    expect(() => keystoreProperties({ password: 'p\nkeyAlias=evil', keyAlias: 'a', storeFile: 'f' })).toThrow()
  })
})
