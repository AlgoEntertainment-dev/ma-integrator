// ライセンス：HTTP API ＋ Lambda ＋ DynamoDB ＋ KMS の署名の鍵。
import { CfnOutput, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2'
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as kms from 'aws-cdk-lib/aws-kms'
import type { Construct } from 'constructs'
import { lambdaFunction, table, type Names } from './common.ts'

export interface LicenseStackProps extends StackProps {
  cloudDir: string
  names: Names
  paddleEnvironment: 'sandbox' | 'live'
  /** 画面に出す値段（JSON の文字列） */
  planPrices: string
}

export class LicenseStack extends Stack {
  /** 札の署名の鍵。中継が、公開鍵を読むのに使う */
  readonly signingKey: kms.IKey

  constructor(scope: Construct, id: string, props: LicenseStackProps) {
    super(scope, id, props)
    const { names } = props

    // ライセンスの表。消えると困るので、35日前までの、好きな時点に戻せるようにしておく
    const licenses = table(this, 'Licenses', true)

    // 札の署名の鍵。Ed25519。秘密の鍵は、KMS の外に取り出せない。カタログ用・更新用の鍵とは、別の鍵。
    // スタックを消しても、鍵は残す（消すと、配った札を、もう作り直せない）。月に約1ドルかかる
    const signingKey = new kms.Key(this, 'SigningKey', {
      description: 'ライセンスの札の署名（Ed25519）',
      keySpec: kms.KeySpec.ECC_NIST_EDWARDS25519,
      keyUsage: kms.KeyUsage.SIGN_VERIFY,
      alias: 'alias/' + names.resource + '-license-signing',
      removalPolicy: RemovalPolicy.RETAIN,
    })
    this.signingKey = signingKey

    const handler = lambdaFunction(this, 'LicenseFunction', {
      cloudDir: props.cloudDir,
      entry: 'license-http.ts',
      description: 'ライセンスの窓口（試用・申し込み・番号の受け取り・札の発行・支払いの知らせ）',
      environment: {
        TABLE_NAME: licenses.tableName,
        LICENSE_KMS_KEY_ID: signingKey.keyArn,
        PARAM_PREFIX: names.parameters,
        PADDLE_ENVIRONMENT: props.paddleEnvironment,
        PLAN_PRICES: props.planPrices,
      },
    })
    // 表でできるのは、1件ずつの読み書きだけ（全部を読む Scan は、できない）
    licenses.grant(handler, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem')
    // 鍵でできるのは、署名することと、公開鍵を読むことだけ
    signingKey.grant(handler, 'kms:Sign', 'kms:GetPublicKey')
    // 支払いの会社の設定（持ち主が、SSM に登録する）。読めるのは、いま使っている環境（sandbox か live）のものだけ
    handler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameters'],
        resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: names.parameters.slice(1) + '/paddle/' + props.paddleEnvironment + '/*' })],
      }),
    )

    const api = new apigwv2.HttpApi(this, 'LicenseApi', {
      apiName: names.resource + '-license',
      description: 'ライセンスの窓口',
      createDefaultStage: false,
    })
    api.addRoutes({ path: '/v1/{proxy+}', methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.POST], integration: new HttpLambdaIntegration('LicenseIntegration', handler) })
    // いたずらで、料金がふくらまないように、1秒あたりの回数をしぼる（WAF は、毎月の料金がかかるので、付けていない）
    new apigwv2.HttpStage(this, 'LicenseStage', { httpApi: api, stageName: '$default', autoDeploy: true, throttle: { rateLimit: 20, burstLimit: 40 } })

    new CfnOutput(this, 'LicenseUrl', { value: api.apiEndpoint, description: 'ライセンスの窓口の URL（アプリの設定と、Paddle の知らせの宛先 <URL>/v1/webhook/paddle に使う）' })
    new CfnOutput(this, 'SigningKeyArn', { value: signingKey.keyArn, description: '署名の鍵（公開鍵は aws kms get-public-key で読む）' })
    new CfnOutput(this, 'LicenseTableName', { value: licenses.tableName })
  }
}
