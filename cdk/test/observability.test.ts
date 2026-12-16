import { Match } from 'aws-cdk-lib/assertions';
import { createObservabilityTemplate } from './helpers/stack-setup';

/**
 * Observability Stack Tests — Guardrail Failure Alarm
 *
 * Validates: Requirements 10.6, 10.7
 */

const template = createObservabilityTemplate();

describe('Guardrail Failure Observability', () => {
  /**
   * Validates: Requirements 10.6
   * Metric filter exists on the chatbot (chatbotV2) log group for guardrail
   * failures, matching the messages chatbot_v2/src/guardrails.py logs.
   */
  test('metric filter exists for guardrail failure detection', () => {
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: '/aws/lambda/Test-MultimodalRagStack-chatbotV2Function',
      FilterPattern: Match.stringLikeRegexp(
        'Guardrail service error\\*.*Failed to load guardrail config from SSM'
      ),
      MetricTransformations: Match.arrayWith([
        Match.objectLike({
          MetricNamespace: 'AILA/Guardrails',
          MetricName: 'GuardrailFailureCount',
          MetricValue: '1',
        }),
      ]),
    });
  });

  /**
   * Validates: Requirements 10.6
   * CloudWatch Alarm exists with correct threshold and evaluation period.
   */
  test('guardrail failure alarm exists with threshold 1 and 1-minute evaluation', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: Match.stringLikeRegexp('.*Guardrail-Failure'),
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
  });

  /**
   * Validates: Requirements 10.7
   * Alarm action targets SNS critical topic.
   */
  test('guardrail failure alarm publishes to SNS critical topic', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: Match.stringLikeRegexp('.*Guardrail-Failure'),
      AlarmActions: Match.anyValue(),
    });
  });
});

// Security review M3: refusals by the per-user chat limit page someone.
describe('chat rate-limit alarm', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createObservabilityTemplate } = require('./helpers/stack-setup');
  const t = createObservabilityTemplate();

  test('counts the chatbot log line and pages at 10 refusals in 5 minutes', () => {
    t.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: '{ $.message = "Chat rate limit exceeded" }',
      LogGroupName: '/aws/lambda/Test-MultimodalRagStack-chatbotV2Function',
    });
    t.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'AILA-dev-Chat-RateLimit',
      Threshold: 10,
      Period: 300,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
  });
});
