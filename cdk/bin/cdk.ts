#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { Tags } from 'aws-cdk-lib';
import { AmplifyStack } from '../lib/amplify-stack';
import { ApiGatewayStack } from '../lib/api-gateway-stack';
import { DatabaseStack } from '../lib/database-stack';
import { DBFlowStack } from '../lib/dbFlow-stack';
import { ObservabilityStack } from '../lib/observability-stack';
import { MultimodalRagStack } from '../lib/multimodal-rag-stack';
import { VpcStack } from '../lib/vpc-stack';
const app = new cdk.App();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION
};
const StackPrefix = app.node.tryGetContext("StackPrefix");
const environment = app.node.tryGetContext("environment");
const vpcStack = new VpcStack(app, `${StackPrefix}-VpcStack`, { env, environment });
const dbStack = new DatabaseStack(app, `${StackPrefix}-DatabaseStack`, vpcStack, { env, environment });
const multimodalRagStack = new MultimodalRagStack(app, `${StackPrefix}-MultimodalRagStack`, dbStack, vpcStack, { env, environment });
multimodalRagStack.addStackDependency(dbStack);
const apiStack = new ApiGatewayStack(app, `${StackPrefix}-ApiGatewayStack`, dbStack, vpcStack, multimodalRagStack, { env, environment });
apiStack.addStackDependency(multimodalRagStack);
const observabilityStack = new ObservabilityStack(app, `${StackPrefix}-ObservabilityStack`, {
  env,
  environment: environment || 'dev',
  apiGatewayRestApiId: `${StackPrefix}-ApiGatewayStack-API`,
  apiGatewayStageName: 'prod',
  lambdaFunctions: apiStack.lambdaFunctionInfos,
  rdsInstanceId: dbStack.dbInstanceIdentifier,
  rdsAllocatedStorage: dbStack.dbAllocatedStorageGb,
  rdsInstanceClass: dbStack.dbInstanceClass,
  messagesQueueName: apiStack.messagesQueue.queueName,
  messagesQueueArn: apiStack.messagesQueue.queueArn,
  dlqName: apiStack.messagesQueueDlq.queueName,
  dlqArn: apiStack.messagesQueueDlq.queueArn,
  extraDlqNames: [
    `${multimodalRagStack.node.id}-enrichmentDlq`,
    `${multimodalRagStack.node.id}-rdsProjectionDlq`,
  ],
  consumedDlqNames: [`${multimodalRagStack.node.id}-enrichmentDlq`],
  appSyncApiId: apiStack.appSyncApiId,
  containerLambdaNames: apiStack.lambdaFunctionInfos
    .filter((fn) => fn.isContainer)
    .map((fn) => fn.functionName),
});
observabilityStack.addStackDependency(apiStack);
const dbFlowStack = new DBFlowStack(app, `${StackPrefix}-DBFlowStack`, vpcStack, dbStack, apiStack, { env });
const amplifyStack = new AmplifyStack(app, `${StackPrefix}-AmplifyStack`, apiStack, { env, environment });
Tags.of(app).add("app", "AI-Learning-Assistant");

// Termination protection on every stack (Security Hub CloudFormation.3): a
// stray `cdk destroy` or console delete fails until it is switched off. The
// control stays failed account-wide because of UBC's StackSet stacks.
for (const stack of [vpcStack, dbStack, multimodalRagStack, apiStack, observabilityStack, dbFlowStack, amplifyStack]) {
  stack.terminationProtection = true;
}