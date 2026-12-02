// 運営のサーバーの構成（AWS CDK）。3つのまとまり（スタック）を作る：
//   <productName>CloudLicense     ライセンス（HTTP API ＋ Lambda ＋ DynamoDB ＋ KMS の署名の鍵）
//   <productName>CloudRelay       中継と通知（WebSocket API ＋ Lambda ＋ DynamoDB）
//   <productName>CloudDeployRole  GitHub Actions が、置くときに使うロール（OIDC。アクセスキーは作らない）
// どれも、使った分だけの料金。毎月決まってかかるのは、KMS の鍵（1つで、月に約1ドル）だけ。
// 実際に AWS に置くのは、持ち主だけ（docs/setup/aws-cloud.md）。ここで決めるのは、形だけ。秘密の値は、入れない。
//
// 設定（cdk の -c 名前=値 で渡す。どれも、無くてもよい）：
//   githubRepo            GitHub の「持ち主/リポジトリ」。渡したときだけ、置くためのロールのスタックを作る
//   githubSub             OIDC の sub を、そのまま指定する（下の説明を見ること）
//   createOidcProvider    true なら、GitHub の OIDC プロバイダーも作る（配布元のスタックなどで、もう作ってあれば false。既定は false）
//   requireLicense        true なら、中継は、ライセンスの札が無いエンジンを断る（既定は false）
//   paddleEnvironment     sandbox（試験用。既定）か live（本番）
//   planPrices            画面に出す値段（JSON の文字列）。例：{"dev":{"amount":1200,"currency":"JPY","interval":"month"}}
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { App } from 'aws-cdk-lib'
import { DeployRoleStack } from '../lib/deploy-role-stack.ts'
import { LicenseStack } from '../lib/license-stack.ts'
import { RelayStack } from '../lib/relay-stack.ts'

// cdk は、cdk.json のある場所（cloud/）で、このファイルを動かす。アプリの名前は、1つ上の app.config.json から読む
const cloudDir = process.cwd()
const appConfig = JSON.parse(readFileSync(join(cloudDir, '..', 'app.config.json'), 'utf8')) as { displayName: string; productName: string; slug: string; mobileIdentifier: string }

const app = new App()
const context = (name: string): string | undefined => {
  const value: unknown = app.node.tryGetContext(name)
  if (value === undefined || value === null || value === '') return undefined
  // cdk が、値を JSON として読んで渡してくることがあるので、文字にそろえる
  return typeof value === 'string' ? value : JSON.stringify(value)
}

const names = {
  /** スタックの名前の頭（例：MultiAIChatCloud） */
  stack: appConfig.productName + 'Cloud',
  /** リソースの名前の頭（例：multiaichat-cloud） */
  resource: appConfig.slug + '-cloud',
  /** SSM のパラメーターの名前の頭（例：/multiaichat/cloud） */
  parameters: '/' + appConfig.slug + '/cloud',
}
const env = process.env.CDK_DEFAULT_ACCOUNT && process.env.CDK_DEFAULT_REGION ? { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION } : undefined
const paddleEnvironment = context('paddleEnvironment') === 'live' ? 'live' : 'sandbox'
const planPrices = context('planPrices') ?? '{}'
try {
  JSON.parse(planPrices)
} catch {
  throw new Error('planPrices は、JSON の形にしてください（例：{"dev":{"amount":1200,"currency":"JPY","interval":"month"}}）')
}

const license = new LicenseStack(app, names.stack + 'License', {
  env,
  description: appConfig.productName + ' のライセンス（HTTP API・Lambda・DynamoDB・KMS の署名の鍵）',
  cloudDir,
  names,
  paddleEnvironment,
  planPrices,
})

new RelayStack(app, names.stack + 'Relay', {
  env,
  description: appConfig.productName + ' の中継と通知（WebSocket API・Lambda・DynamoDB）',
  cloudDir,
  names,
  appDisplayName: appConfig.displayName,
  mobileIdentifier: appConfig.mobileIdentifier,
  requireLicense: context('requireLicense') === 'true',
  licenseKey: license.signingKey,
})

// GitHub Actions が使うロール。リポジトリを渡したときだけ作る（持ち主が、最初に1回、手で置く）
const githubRepo = context('githubRepo')
const githubSub = context('githubSub')
if (githubRepo || githubSub) {
  new DeployRoleStack(app, names.stack + 'DeployRole', {
    env,
    description: appConfig.productName + ' の運営のサーバーを、GitHub Actions から置くためのロール（OIDC）',
    names,
    // 使えるのは、このリポジトリの、production という環境（Environment）からの実行だけ。
    // 注意：2026-07-15 より後に作ったリポジトリは、sub の形が違う（repo:持ち主@番号/リポジトリ@番号:environment:production）。
    // そのときは、githubSub に、その形の文字列を、そのまま渡す（docs/setup/aws-cloud.md の「3」）。
    subject: githubSub ?? 'repo:' + githubRepo + ':environment:production',
    createOidcProvider: context('createOidcProvider') === 'true',
  })
}
