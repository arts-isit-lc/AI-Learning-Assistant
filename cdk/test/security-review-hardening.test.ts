/**
 * Infrastructure fixes from the December 2026 security review that aren't
 * covered by a more specific suite:
 *  - L5: no CUSTOM_AUTH flow; no DynamoDB table-management actions on the
 *    chatbot role; no browser CORS on the two legacy buckets.
 *  - L8: chat-log exports expire after 30 days.
 *  - L4: the IR bucket takes browser uploads only as presigned POSTs.
 */
import { createTestStacks } from './helpers/stack-setup';

const { apiTemplate, ragTemplate } = createTestStacks();

type Resource = { Properties: Record<string, any> };
const resources = (template: typeof apiTemplate, type: string) =>
  Object.entries(template.findResources(type)) as Array<[string, Resource]>;

describe('L5: unused surface removed', () => {
  it('the app client allows no custom-challenge sign-in', () => {
    const [[, client]] = resources(apiTemplate, 'AWS::Cognito::UserPoolClient');
    expect(client.Properties.ExplicitAuthFlows).not.toContain('ALLOW_CUSTOM_AUTH');
    expect(client.Properties.ExplicitAuthFlows).toContain('ALLOW_USER_SRP_AUTH');
  });

  it('the chatbot role cannot create, list or describe DynamoDB tables', () => {
    const roles = resources(ragTemplate, 'AWS::IAM::Role').filter(([id]) =>
      id.includes('chatbotV2Role')
    );
    expect(roles).toHaveLength(1);
    const policy = JSON.stringify(roles[0][1].Properties.Policies);
    for (const action of ['dynamodb:CreateTable', 'dynamodb:ListTables', 'dynamodb:DescribeTable']) {
      expect(policy).not.toContain(action);
    }
  });

  it.each(['embeddingStorageBucket', 'DataIngestionBucket'])(
    'the legacy %s has no browser CORS',
    (name) => {
      const buckets = resources(apiTemplate, 'AWS::S3::Bucket').filter(([id]) => id.includes(name));
      expect(buckets).toHaveLength(1);
      expect(buckets[0][1].Properties.CorsConfiguration).toBeUndefined();
    }
  );
});

describe('L8: chat-log exports expire', () => {
  it('the chat-log bucket deletes exports after 30 days', () => {
    const buckets = resources(apiTemplate, 'AWS::S3::Bucket').filter(([id]) =>
      id.includes('chatlogsBucket')
    );
    expect(buckets).toHaveLength(1);
    expect(buckets[0][1].Properties.LifecycleConfiguration.Rules).toEqual(
      expect.arrayContaining([expect.objectContaining({ ExpirationInDays: 30, Status: 'Enabled' })])
    );
  });
});

describe('L4: uploads are size-capped presigned POSTs', () => {
  it('the IR bucket allows browser GET, HEAD and POST, not PUT', () => {
    const buckets = resources(ragTemplate, 'AWS::S3::Bucket').filter(([id]) => id.includes('irBucket'));
    expect(buckets).toHaveLength(1);
    const [rule] = buckets[0][1].Properties.CorsConfiguration.CorsRules;
    expect([...rule.AllowedMethods].sort()).toEqual(['GET', 'HEAD', 'POST']);
  });
});

describe('L7: API Gateway validates required parameters', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const yaml = require('js-yaml');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('path');
  const spec = yaml.load(
    fs.readFileSync(path.join(__dirname, '..', 'OpenAPI_Swagger_Definition.yaml'), 'utf8')
  );

  it('the default validator checks parameters (its keys used to end in a stray quote)', () => {
    expect(spec['x-amazon-apigateway-request-validator']).toBe('params-only');
    expect(spec['x-amazon-apigateway-request-validators']['params-only']).toEqual({
      validateRequestParameters: true,
      validateRequestBody: false,
    });
  });

  it('no operation overrides the default validator', () => {
    const overrides: string[] = [];
    for (const [p, ops] of Object.entries<any>(spec.paths)) {
      for (const [method, op] of Object.entries<any>(ops)) {
        if (op['x-amazon-apigateway-request-validator']) overrides.push(`${method} ${p}`);
      }
    }
    expect(overrides).toEqual([]);
  });

  // Parameters the spec once marked required but the Lambda never reads (or
  // treats as optional). Required, the validator would refuse a request that
  // works today.
  it.each([
    ['/instructor/generate_presigned_url', 'get', 'module_name'],
    ['/instructor/get_all_files', 'get', 'module_name'],
    ['/instructor/delete_file', 'delete', 'module_name'],
    ['/instructor/delete_module_s3', 'delete', 'module_name'],
    ['/student/update_module_score', 'post', 'llm_verdict'],
  ])('%s %s keeps %s optional', (p, method, name) => {
    const param = spec.paths[p][method].parameters.find((x: any) => x.name === name);
    expect(param.required).toBe(false);
  });
});

describe('L5: sign-in flows', () => {
  it('allows SRP and the IAM-gated admin flow, never the plain-password or custom flows', () => {
    const [[, client]] = resources(apiTemplate, 'AWS::Cognito::UserPoolClient');
    const flows = client.Properties.ExplicitAuthFlows;
    expect(flows).toEqual(expect.arrayContaining(['ALLOW_USER_SRP_AUTH', 'ALLOW_ADMIN_USER_PASSWORD_AUTH']));
    expect(flows).not.toContain('ALLOW_USER_PASSWORD_AUTH');
    expect(flows).not.toContain('ALLOW_CUSTOM_AUTH');
  });

  it('the Cognito secret no longer names an identity pool', () => {
    const secrets = resources(apiTemplate, 'AWS::SecretsManager::Secret');
    expect(JSON.stringify(secrets)).not.toContain('VITE_IDENTITY_POOL_ID');
  });
});

describe('M5: no API-stack function holds the master or table-creator credentials', () => {
  const lambdas = resources(apiTemplate, 'AWS::Lambda::Function');
  const policies = resources(apiTemplate, 'AWS::IAM::Policy');

  it('no function environment names the master or table-creator secret', () => {
    const offending = lambdas
      .filter(([, fn]) => {
        const env = JSON.stringify(fn.Properties.Environment ?? {});
        return /credentials\/rdsDbCredential|TableCreator/.test(env);
      })
      .map(([id]) => id);
    expect(offending).toEqual([]);
  });

  it('no policy grants the master or table-creator secret', () => {
    const offending = policies
      .filter(([, p]) => /credentials\/rdsDbCredential|TableCreator/.test(JSON.stringify(p.Properties.PolicyDocument)))
      .map(([id]) => id);
    expect(offending).toEqual([]);
  });

  it.each([
    'GeneratePreSignedURLFunc',
    'orphanCleanupFunc',
    'adminFunction',
    'addStudentOnSignUp',
    'adjustUserRoles',
  ])('%s connects with the app user secret', (name) => {
    const fn = lambdas.find(([id]) => id.includes(name));
    expect(fn).toBeDefined();
    expect(JSON.stringify(fn![1].Properties.Environment.Variables.SM_DB_CREDENTIALS)).toMatch(/userCredentials\/rdsDbCredential|secretPathUser|rdsDbCredential/);
    expect(JSON.stringify(fn![1].Properties.Environment.Variables.SM_DB_CREDENTIALS)).not.toMatch(/TableCreator|credentials\/rdsDbCredential/);
  });
});

describe('M3: per-user chat turn limit', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { sizingFor } = require('../lib/constants/sizing');

  it('a TTL counter table exists and only the chatbot can increment it', () => {
    const tables = resources(ragTemplate, 'AWS::DynamoDB::Table').filter(([id]) => id.includes('chatRateLimitTable'));
    expect(tables).toHaveLength(1);
    const [tableId, table] = tables[0];
    expect(table.Properties.TimeToLiveSpecification).toEqual({ AttributeName: 'expires_at', Enabled: true });
    expect(table.Properties.DeletionProtectionEnabled).toBe(true);

    const [, chatbotRole] = resources(ragTemplate, 'AWS::IAM::Role').find(([id]) => id.includes('chatbotV2Role'))!;
    const grant = JSON.stringify(chatbotRole.Properties.Policies);
    expect(grant).toContain(tableId);
    const statements = chatbotRole.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
    const onTable = statements.filter((s: any) => JSON.stringify(s.Resource).includes(tableId));
    expect(onTable.map((s: any) => s.Action)).toEqual(['dynamodb:UpdateItem']);
  });

  it('the chatbot is told the table and the hourly limit', () => {
    const [, chatbot] = resources(ragTemplate, 'AWS::Lambda::Function').find(([id]) => id === 'chatbotV2Function')!;
    const env = chatbot.Properties.Environment.Variables;
    expect(env.CHAT_TURNS_PER_HOUR).toBe('100');
    expect(JSON.stringify(env.CHAT_RATE_LIMIT_TABLE)).toContain('chatRateLimitTable');
  });

  it('reserves chatbot concurrency in prod only', () => {
    expect(sizingFor('prod').chatbotReservedConcurrency).toBe(200);
    expect(sizingFor('dev').chatbotReservedConcurrency).toBeUndefined();
    const [, chatbot] = resources(ragTemplate, 'AWS::Lambda::Function').find(([id]) => id === 'chatbotV2Function')!;
    expect(chatbot.Properties.ReservedConcurrentExecutions).toBeUndefined();
  });
});
