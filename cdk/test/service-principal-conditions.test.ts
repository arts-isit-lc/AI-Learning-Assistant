/**
 * Security review L3: resource policies that name an AWS service principal must
 * say which resource may use them. A bare service principal lets that service
 * act on behalf of any account (the confused-deputy problem), and Security Hub
 * Lambda.1 flags it.
 *
 *  - Every API Gateway invoke permission carries a SourceArn. The authorizers'
 *    used to have none, so any account's API Gateway could invoke them.
 *  - Nothing grants the Lambda service principal: the notification Lambda's
 *    invoke grant and the messages queue's SendMessage policy served the removed
 *    V1 chatbot. Lambdas call each other and SQS with their own roles.
 */
import { createTestStacks } from './helpers/stack-setup';

const { apiTemplate, ragTemplate } = createTestStacks();

function permissions(template: ReturnType<typeof createTestStacks>['apiTemplate']) {
  return Object.entries(template.findResources('AWS::Lambda::Permission')) as Array<
    [string, { Properties: Record<string, any> }]
  >;
}

const principalOf = (props: Record<string, any>) => JSON.stringify(props.Principal);

describe('service-principal permissions are scoped (security review L3)', () => {
  it.each([
    ['ApiGatewayStack', apiTemplate],
    ['MultimodalRagStack', ragTemplate],
  ])('every API Gateway invoke permission in %s has a SourceArn', (_name, template) => {
    const unscoped = permissions(template)
      .filter(([, r]) => principalOf(r.Properties).includes('apigateway.amazonaws.com'))
      .filter(([, r]) => !r.Properties.SourceArn)
      .map(([id]) => id);
    expect(unscoped).toEqual([]);
  });

  it('the three authorizers may be invoked only by this API', () => {
    const authorizerPerms = permissions(apiTemplate).filter(([, r]) =>
      JSON.stringify(r.Properties.FunctionName).includes('LambdaAuthorizer')
    );
    expect(authorizerPerms).toHaveLength(3);
    for (const [, r] of authorizerPerms) {
      const source = JSON.stringify(r.Properties.SourceArn);
      expect(source).toContain('/authorizers/*');
      expect(source).toContain('Ref');
    }
  });

  it.each([
    ['ApiGatewayStack', apiTemplate],
    ['MultimodalRagStack', ragTemplate],
  ])('no permission in %s grants the Lambda service principal', (_name, template) => {
    const lambdaPrincipal = permissions(template)
      .filter(([, r]) => principalOf(r.Properties).includes('lambda.amazonaws.com'))
      .map(([id]) => id);
    expect(lambdaPrincipal).toEqual([]);
  });

  it('no SQS queue policy grants the Lambda service principal', () => {
    const policies = Object.values(apiTemplate.findResources('AWS::SQS::QueuePolicy'));
    const offending = policies.filter((p: any) =>
      JSON.stringify(p.Properties.PolicyDocument).includes('lambda.amazonaws.com')
    );
    expect(offending).toEqual([]);
  });
});
