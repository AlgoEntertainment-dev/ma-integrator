// GitHub Actions が、運営のサーバーを置くときに使うロール。
// 鍵（アクセスキー）は作らない。GitHub が出す、その場かぎりの札（OIDC）で、このロールを借りる。
// このロールが直接できるのは、「cdk bootstrap が作ったロール」を借りることだけ（実際に置くのは、そちらのロール）。
import { Aws, CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib'
import * as iam from 'aws-cdk-lib/aws-iam'
import type { Construct } from 'constructs'
import type { Names } from './common.ts'

const GITHUB = 'token.actions.githubusercontent.com'

export interface DeployRoleStackProps extends StackProps {
  names: Names
  /**
   * 借りてよい相手（OIDC の sub）。ふつうは repo:持ち主/リポジトリ:environment:production。
   * 2026-07-15 より後に作ったリポジトリは、形が違う：repo:持ち主@番号/リポジトリ@番号:environment:production
   */
  subject: string
  /** GitHub の OIDC プロバイダーを、ここで作るか（1つの AWS アカウントに、1つしか作れない） */
  createOidcProvider: boolean
}

export class DeployRoleStack extends Stack {
  constructor(scope: Construct, id: string, props: DeployRoleStackProps) {
    super(scope, id, props)

    const providerArn = props.createOidcProvider
      ? new iam.CfnOIDCProvider(this, 'GitHubOidc', { url: 'https://' + GITHUB, clientIdList: ['sts.amazonaws.com'] }).attrArn
      : 'arn:' + Aws.PARTITION + ':iam::' + Aws.ACCOUNT_ID + ':oidc-provider/' + GITHUB

    const role = new iam.Role(this, 'DeployRole', {
      roleName: props.names.resource + '-deploy',
      // IAM のロールの説明には、日本語を入れられない（英数字と記号だけ）
      description: 'Used by GitHub Actions (OIDC) to deploy the cloud stacks (relay and license)',
      maxSessionDuration: Duration.hours(1),
      // 使えるのは、決まったリポジトリの、production という環境（Environment）からの実行だけ
      assumedBy: new iam.FederatedPrincipal(
        providerArn,
        { StringEquals: { [GITHUB + ':aud']: 'sts.amazonaws.com', [GITHUB + ':sub']: props.subject } },
        'sts:AssumeRoleWithWebIdentity',
      ),
    })
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        // cdk bootstrap が作った、置くためのロールたち（deploy・file-publishing・image-publishing・lookup）
        resources: ['arn:' + Aws.PARTITION + ':iam::' + Aws.ACCOUNT_ID + ':role/cdk-hnb659fds-*-role-' + Aws.ACCOUNT_ID + '-*'],
      }),
    )

    new CfnOutput(this, 'DeployRoleArn', { value: role.roleArn, description: 'GitHub の Variables の CLOUD_DEPLOY_ROLE_ARN に入れる値' })
  }
}
