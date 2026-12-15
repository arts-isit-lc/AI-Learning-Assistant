import { Match, Template } from 'aws-cdk-lib/assertions';
import { createTestStacks } from './helpers/stack-setup';

/**
 * Settings that let a large document (939 pages, ~12,300 retrieval units)
 * finish ingestion and enrichment (CLAUDE_HISTORY.md, 2026-12-15).
 */
describe('large document limits', () => {
  let ragTemplate: Template;
  let lambdaFunctionInfos: ReturnType<typeof createTestStacks>['lambdaFunctionInfos'];

  beforeAll(() => {
    ({ ragTemplate, lambdaFunctionInfos } = createTestStacks());
  });

  test('observability sees the real ingestion timeout', () => {
    // timeoutSeconds sets the duration alarm (80% of timeout, Tier 1 functions
    // only). It's read from the function, so it can't go stale again.
    const ingestion = lambdaFunctionInfos.find(
      (fn) => fn.functionName === 'Test-MultimodalRagStack-ragIngestionFunction'
    );
    expect(ingestion?.timeoutSeconds).toBe(900);
  });

  test('enrichment embeds with 6 workers and describes up to 300 images, 12 at a time', () => {
    ragTemplate.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'Test-MultimodalRagStack-ragEnrichmentFunction',
      Timeout: 900,
      Environment: {
        Variables: Match.objectLike({
          EMBED_CONCURRENCY: '6',
          VISION_CAP: '300',
          VISION_CONCURRENCY: '12',
          VISION_TIME_BUDGET_SECONDS: '300',
        }),
      },
    });
  });

  test('ingestion rejects PDFs over 1,000 pages', () => {
    ragTemplate.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'Test-MultimodalRagStack-ragIngestionFunction',
      Environment: {
        Variables: Match.objectLike({ MAX_PDF_PAGES: '1000' }),
      },
    });
  });
});
