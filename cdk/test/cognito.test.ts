import { createTestStacks } from './helpers/stack-setup';
import { Template, Match } from 'aws-cdk-lib/assertions';

/**
 * Cognito Security Tests
 *
 * These tests verify that the Cognito user pool enforces a strong password
 * policy: minimum length 10, requiring lowercase, uppercase, digits, and symbols.
 *
 * Validates: Requirement 24.3
 */

let apiTemplate: Template;

beforeAll(() => {
  const stacks = createTestStacks();
  apiTemplate = stacks.apiTemplate;
});

describe('Cognito Security', () => {
  /**
   * Validates: Requirement 24.3
   * The Cognito user pool password policy must require minimum length 10,
   * lowercase, uppercase, digits, and symbols.
   */
  test('Cognito user pool password policy requires min length 10, lowercase, uppercase, digits, and symbols', () => {
    const json = apiTemplate.toJSON();
    const resources = json.Resources ?? {};

    const userPools = Object.entries(resources).filter(
      ([, resource]) => (resource as Record<string, unknown>).Type === 'AWS::Cognito::UserPool'
    );

    expect(userPools.length).toBeGreaterThan(0);

    for (const [logicalId, resource] of userPools) {
      const props = (resource as Record<string, unknown>).Properties as Record<string, unknown>;
      const policies = props.Policies as Record<string, unknown> | undefined;
      const passwordPolicy = policies?.PasswordPolicy as Record<string, unknown> | undefined;

      expect({
        userPool: logicalId,
        hasPasswordPolicy: passwordPolicy !== undefined,
        minimumLength: passwordPolicy?.MinimumLength,
        requireLowercase: passwordPolicy?.RequireLowercase,
        requireUppercase: passwordPolicy?.RequireUppercase,
        requireNumbers: passwordPolicy?.RequireNumbers,
        requireSymbols: passwordPolicy?.RequireSymbols,
      }).toEqual(
        expect.objectContaining({
          hasPasswordPolicy: true,
          minimumLength: 10,
          requireLowercase: true,
          requireUppercase: true,
          requireNumbers: true,
          requireSymbols: true,
        })
      );
    }
  });

  /**
   * Session hardening: the user pool client must cap token lifetimes so a
   * session cannot outlive 24h without re-authentication. Access/ID tokens stay
   * at 1h; the refresh token is reduced from the Cognito 30-day default to 24h.
   *
   * CDK always serializes token validity in MINUTES with a TokenValidityUnits
   * block, so 1h -> 60 and 24h -> 1440.
   */
  test('Cognito user pool client caps token validity (access/ID 1h, refresh 24h)', () => {
    apiTemplate.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AccessTokenValidity: 60,
      IdTokenValidity: 60,
      RefreshTokenValidity: 1440,
      TokenValidityUnits: {
        AccessToken: 'minutes',
        IdToken: 'minutes',
        RefreshToken: 'minutes',
      },
    });
  });

  /**
   * User provisioning triggers must stay wired: PreSignUp gates the email domain,
   * PostConfirmation authoritatively creates the "Users" row, and
   * PostAuthentication provides the self-heal net that recreates a missing row on
   * next sign-in. If any of these is dropped, the orphaned-user bug (Confirmed in
   * Cognito, absent from the DB) can return.
   */
  test('the app client does not reveal whether an account exists', () => {
    apiTemplate.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      PreventUserExistenceErrors: 'ENABLED',
    });
  });

  test('an email change only takes effect after the new address is verified', () => {
    // Every API identifies users by the email claim, and adjustUserRoles copies
    // the DB role for that email into Cognito groups. Without this setting an
    // unverified email change went straight into the ID token.
    apiTemplate.hasResourceProperties('AWS::Cognito::UserPool', {
      UserAttributeUpdateSettings: {
        AttributesRequireVerificationBeforeUpdate: ['email'],
      },
    });
  });

  test('Cognito user pool wires PreSignUp, PostConfirmation, and PostAuthentication triggers', () => {
    apiTemplate.hasResourceProperties('AWS::Cognito::UserPool', {
      LambdaConfig: Match.objectLike({
        PreSignUp: Match.anyValue(),
        PostConfirmation: Match.anyValue(),
        PostAuthentication: Match.anyValue(),
      }),
    });
  });
});
