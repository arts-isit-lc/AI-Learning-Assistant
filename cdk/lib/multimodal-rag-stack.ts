import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaEventSources from "aws-cdk-lib/aws-lambda-event-sources";
import * as lambdaDestinations from "aws-cdk-lib/aws-lambda-destinations";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as logs from "aws-cdk-lib/aws-logs";
import * as ecr_assets from "aws-cdk-lib/aws-ecr-assets";
import { Construct } from "constructs";
import { Duration } from "aws-cdk-lib";
import { DatabaseStack } from "./database-stack";
import { VpcStack } from "./vpc-stack";
import { resolveAllowedOrigins } from "./constants/cors";
import { addDailyWarmup } from "./warmup";
import { sizingFor } from "./constants/sizing";
import {
  SONNET_45,
  HAIKU_45,
  TITAN_EMBED_V2,
  crisInvokeResources,
  inRegionModelResource,
} from "./constants/bedrock";

export class MultimodalRagStack extends cdk.Stack {
  public readonly irBucket: s3.Bucket;
  public readonly embeddingCacheTable: dynamodb.Table;
  public readonly enrichmentCacheTable: dynamodb.Table;
  public readonly enrichmentQueue: sqs.Queue;
  public readonly enrichmentDlq: sqs.Queue;
  public readonly ragIngestionFunction: lambda.DockerImageFunction;
  public readonly ragIngestionFailureFunction: lambda.DockerImageFunction;
  public readonly ragEnrichmentFunction: lambda.DockerImageFunction;
  public readonly ragRetrievalFunction: lambda.DockerImageFunction;
  public readonly sessionStateTable: dynamodb.Table;
  public readonly chatbotV2Function: lambda.DockerImageFunction;

  constructor(
    scope: Construct,
    id: string,
    db: DatabaseStack,
    vpc: VpcStack,
    props?: cdk.StackProps & { environment?: string }
  ) {
    super(scope, id, props);

    const environment = props?.environment || "dev";
    const isProd = environment === "prod";
    const logRetention = isProd
      ? logs.RetentionDays.THREE_MONTHS
      : logs.RetentionDays.ONE_MONTH;
    // Browser origins allowed to reach the presigned-URL IR bucket below.
    const allowedOrigins = resolveAllowedOrigins(this, environment);

    // rds-db:connect on the DB instance's resource ID. Nothing uses IAM
    // database auth (clients sign in with Secrets Manager passwords through
    // the proxy), so DatabaseStack drops these at the P2.1 cutover.
    const rdsDbConnectStatements = (): iam.PolicyStatement[] =>
      db.rdsDbConnectGrants
        ? [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["rds-db:connect"],
              resources: [
                `arn:aws:rds-db:${this.region}:${this.account}:dbuser:${db.dbInstance.instanceResourceId}/*`,
              ],
            }),
          ]
        : [];

    // Explicit CloudWatch log group per Lambda, replacing the deprecated
    // `logRetention` prop (which managed the group via a custom resource).
    // Named to match Lambda's default (`/aws/lambda/<functionName>`) so the IAM
    // log-group scoping and the ObservabilityStack alarms/metric filters keep
    // resolving. DESTROY removal matches the prior ephemeral-in-dev behavior.
    // Because the group is created here, execution roles grant only
    // logs:CreateLogStream/PutLogEvents on `log-group:<name>:*`, never
    // logs:CreateLogGroup. From 2027-04-26 CloudWatch Logs stops granting
    // log-group actions via that `:*` ARN (see CLAUDE_HISTORY.md).
    const makeLogGroup = (functionName: string) =>
      new logs.LogGroup(this, `${functionName}-LogGroup`, {
        logGroupName: `/aws/lambda/${functionName}`,
        retention: logRetention,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });

    // ─── S3: IR Persistence Bucket ────────────────────────────────────────────
    // S3 bucket names are GLOBALLY unique across every AWS account. dev and prod
    // share the same StackPrefix and deploy to different accounts, so an
    // un-namespaced name collides — prod cannot create a bucket dev already owns
    // (BucketAlreadyExists). Namespace the name by environment. `dev` keeps its
    // historical un-suffixed name because that bucket already exists with RETAINed
    // IR data (renaming would orphan it); every other environment is suffixed.
    // (The stack's other buckets sidestep this by not setting an explicit name;
    // this one is explicit, so it must carry the environment itself.)
    const irBucketName =
      environment === "dev"
        ? `${id}-ir-bucket`
        : `${id}-ir-bucket-${environment}`;
    this.irBucket = new s3.Bucket(this, `${id}-irBucket`, {
      bucketName: irBucketName.toLowerCase(),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      versioned: false,
      enforceSSL: true,
      // Browsers download with presigned GETs and upload with presigned
      // POSTs, whose policy caps the size (security review L4). No PUT: the
      // backend no longer issues PUT upload URLs.
      cors: [
        {
          allowedHeaders: ["*"],
          allowedMethods: [
            s3.HttpMethods.GET,
            s3.HttpMethods.POST,
            s3.HttpMethods.HEAD,
          ],
          allowedOrigins: allowedOrigins,
        },
      ],
    });

    // ─── DynamoDB: EmbeddingCache Table ───────────────────────────────────────
    this.embeddingCacheTable = new dynamodb.Table(
      this,
      `${id}-embeddingCacheTable`,
      {
        tableName: `${id}-embeddingCacheTable`,
        partitionKey: {
          name: "content_hash",
          type: dynamodb.AttributeType.STRING,
        },
        sortKey: {
          name: "embedding_version",
          type: dynamodb.AttributeType.STRING,
        },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        deletionProtection: true, // Security Hub DynamoDB.6
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }
    );

    // ─── DynamoDB: EnrichmentCache Table ──────────────────────────────────────
    this.enrichmentCacheTable = new dynamodb.Table(
      this,
      `${id}-enrichmentCacheTable`,
      {
        tableName: `${id}-enrichmentCacheTable`,
        partitionKey: {
          name: "content_hash",
          type: dynamodb.AttributeType.STRING,
        },
        sortKey: {
          name: "sort_key",
          type: dynamodb.AttributeType.STRING,
        },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        deletionProtection: true, // Security Hub DynamoDB.6
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }
    );

    // ─── SQS: Enrichment Queue (decouples ingestion → enrichment) ─────────────
    this.enrichmentDlq = new sqs.Queue(this, `${id}-enrichmentDlq`, {
      queueName: `${id}-enrichmentDlq`,
      // ragIngestionFailureFunction consumes it (30 s timeout); AWS recommends
      // a visibility timeout of 6x the consumer's.
      visibilityTimeout: Duration.seconds(180),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.enrichmentQueue = new sqs.Queue(this, `${id}-enrichmentQueue`, {
      queueName: `${id}-enrichmentQueue`,
      visibilityTimeout: Duration.seconds(900),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      deadLetterQueue: {
        queue: this.enrichmentDlq,
        maxReceiveCount: 3,
      },
    });

    // ─── IAM Role: Ingestion Lambda ──────────────────────────────────────────
    const ragIngestionRole = new iam.Role(this, `${id}-ragIngestionRole`, {
      roleName: `${id}-ragIngestionRole`,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      inlinePolicies: {
        ragIngestionPolicy: new iam.PolicyDocument({
          statements: [
            // S3 GetObject on source bucket (courses/* prefix)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["s3:GetObject"],
              resources: [`${this.irBucket.bucketArn}/courses/*`],
            }),
            // S3 PutObject on IR bucket (for persisting DocumentIR)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["s3:PutObject"],
              resources: [`${this.irBucket.bucketArn}/*`],
            }),
            // CloudWatch Logs scoped to ingestion function log group
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "logs:CreateLogStream",
                "logs:PutLogEvents",
              ],
              resources: [
                `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${id}-ragIngestionFunction:*`,
              ],
            }),
            // X-Ray — resource '*' acceptable (service does not support resource-level scoping)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "xray:PutTraceSegments",
                "xray:PutTelemetryRecords",
              ],
              resources: ["*"],
            }),
            // SQS SendMessage to enrichment queue
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["sqs:SendMessage"],
              resources: [this.enrichmentQueue.queueArn],
            }),
            // Secrets Manager — specific DB secret ARN (write per-stage
            // processing_status so the UI can show 'ingesting').
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["secretsmanager:GetSecretValue"],
              resources: [db.secretPathUser.secretArn],
            }),
            // EC2 VPC networking — resource '*' required by AWS for ENI operations
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "ec2:CreateNetworkInterface",
                "ec2:DescribeNetworkInterfaces",
                "ec2:DeleteNetworkInterface",
                "ec2:AssignPrivateIpAddresses",
                "ec2:UnassignPrivateIpAddresses",
              ],
              resources: ["*"],
            }),
            ...rdsDbConnectStatements(),
          ],
        }),
      },
    });

    // ─── IAM Role: Enrichment Lambda ──────────────────────────────────────────
    const ragEnrichmentRole = new iam.Role(this, `${id}-ragEnrichmentRole`, {
      roleName: `${id}-ragEnrichmentRole`,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      inlinePolicies: {
        ragEnrichmentPolicy: new iam.PolicyDocument({
          statements: [
            // S3 GetObject on IR bucket (load DocumentIR for enrichment)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["s3:GetObject"],
              resources: [this.irBucket.bucketArn, `${this.irBucket.bucketArn}/*`],
            }),
            // Bedrock InvokeModel — Claude Haiku 4.5 (vision, Geo-US CRIS) + Titan Embed v2
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["bedrock:InvokeModel"],
              resources: [
                ...crisInvokeResources(HAIKU_45, this.region, this.account),
                inRegionModelResource(TITAN_EMBED_V2, this.region),
              ],
            }),
            // DynamoDB GetItem/PutItem on EmbeddingCache table
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["dynamodb:GetItem", "dynamodb:PutItem"],
              resources: [this.embeddingCacheTable.tableArn],
            }),
            // DynamoDB GetItem/PutItem on EnrichmentCache table
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["dynamodb:GetItem", "dynamodb:PutItem"],
              resources: [this.enrichmentCacheTable.tableArn],
            }),
            // Secrets Manager — specific DB secret ARN
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["secretsmanager:GetSecretValue"],
              resources: [db.secretPathUser.secretArn],
            }),
            // EC2 VPC networking — resource '*' required by AWS for ENI operations
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "ec2:CreateNetworkInterface",
                "ec2:DescribeNetworkInterfaces",
                "ec2:DeleteNetworkInterface",
                "ec2:AssignPrivateIpAddresses",
                "ec2:UnassignPrivateIpAddresses",
              ],
              resources: ["*"],
            }),
            ...rdsDbConnectStatements(),
            // CloudWatch Logs scoped to enrichment function log group
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "logs:CreateLogStream",
                "logs:PutLogEvents",
              ],
              resources: [
                `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${id}-ragEnrichmentFunction:*`,
              ],
            }),
            // X-Ray — resource '*' acceptable (service does not support resource-level scoping)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "xray:PutTraceSegments",
                "xray:PutTelemetryRecords",
              ],
              resources: ["*"],
            }),
            // SQS ReceiveMessage/DeleteMessage/GetQueueAttributes on enrichment queue
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "sqs:ReceiveMessage",
                "sqs:DeleteMessage",
                "sqs:GetQueueAttributes",
              ],
              resources: [this.enrichmentQueue.queueArn],
            }),
          ],
        }),
      },
    });

    // ─── IAM Role: Retrieval + Reasoning Lambda ───────────────────────────────
    const ragRetrievalRole = new iam.Role(this, `${id}-ragRetrievalRole`, {
      roleName: `${id}-ragRetrievalRole`,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      inlinePolicies: {
        ragRetrievalPolicy: new iam.PolicyDocument({
          statements: [
            // Bedrock InvokeModel — Claude Haiku 4.5 (query analysis + single-image
            // vision escalation) + Claude Sonnet 4.5 (multi-image figure comparison),
            // both via Geo-US CRIS, plus Titan Embed v2 (in-Region).
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["bedrock:InvokeModel"],
              resources: [
                ...crisInvokeResources(HAIKU_45, this.region, this.account),
                ...crisInvokeResources(SONNET_45, this.region, this.account),
                inRegionModelResource(TITAN_EMBED_V2, this.region),
              ],
            }),
            // DynamoDB GetItem on EmbeddingCache table (read-only for retrieval)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["dynamodb:GetItem"],
              resources: [this.embeddingCacheTable.tableArn],
            }),
            // Secrets Manager — specific DB secret ARN
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["secretsmanager:GetSecretValue"],
              resources: [db.secretPathUser.secretArn],
            }),
            // EC2 VPC networking — resource '*' required by AWS for ENI operations
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "ec2:CreateNetworkInterface",
                "ec2:DescribeNetworkInterfaces",
                "ec2:DeleteNetworkInterface",
                "ec2:AssignPrivateIpAddresses",
                "ec2:UnassignPrivateIpAddresses",
              ],
              resources: ["*"],
            }),
            ...rdsDbConnectStatements(),
            // S3 GetObject on IR bucket (for image escalation)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["s3:GetObject"],
              resources: [this.irBucket.bucketArn, `${this.irBucket.bucketArn}/*`],
            }),
            // Invoke math_compute (SymPy) for Tier-2 symbolic formula equivalence.
            // Explicit ARN constructed from the deterministic function name
            // (the function is defined later in this stack), least privilege —
            // no '*'. Formula comparison degrades to lexical-only if unavailable.
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["lambda:InvokeFunction"],
              resources: [
                `arn:aws:lambda:${this.region}:${this.account}:function:${id}-mathComputeFunction`,
              ],
            }),
            // CloudWatch Logs scoped to retrieval function log group
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "logs:CreateLogStream",
                "logs:PutLogEvents",
              ],
              resources: [
                `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${id}-ragRetrievalFunction:*`,
              ],
            }),
            // X-Ray — resource '*' acceptable (service does not support resource-level scoping)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "xray:PutTraceSegments",
                "xray:PutTelemetryRecords",
              ],
              resources: ["*"],
            }),
          ],
        }),
      },
    });

    // ─── Docker Lambda: Ingestion ─────────────────────────────────────────────
    this.ragIngestionFunction = new lambda.DockerImageFunction(
      this,
      `${id}-ragIngestionFunction`,
      {
        code: lambda.DockerImageCode.fromImageAsset("./multimodal_rag_v2", {
          cmd: ["multimodal_rag_v2.ingestion.handler.handler"],
          platform: ecr_assets.Platform.LINUX_AMD64,
        }),
        architecture: lambda.Architecture.X86_64,
        // 2048 MB: headroom for a 200 MB upload plus image decoding. At 1024 MB
        // a 140 MB PDF with large photos ran out of memory in prod; images are
        // now downscaled during extraction too (CLAUDE_HISTORY.md, 2026-11-24).
        // Lambda CPU scales with memory, so runs are also faster.
        memorySize: 2048,
        // Lambda's maximum. Extraction time grows with page count: a 939-page
        // PDF took 285 s of the old 300 s limit just to extract
        // (CLAUDE_HISTORY.md, 2026-12-15). Billing follows actual duration.
        timeout: Duration.seconds(900),
        tracing: lambda.Tracing.ACTIVE,
        logGroup: makeLogGroup(`${id}-ragIngestionFunction`),
        vpc: vpc.vpc,
        functionName: `${id}-ragIngestionFunction`,
        role: ragIngestionRole,
        environment: {
          IR_BUCKET_NAME: this.irBucket.bucketName,
          ENRICHMENT_QUEUE_URL: this.enrichmentQueue.queueUrl,
          // DB access so ingestion can write processing_status='ingesting'.
          DB_SECRET_ARN: db.secretPathUser.secretArn,
          DB_PROXY_ENDPOINT: db.rdsProxyEndpoint,
          REGION: this.region,
          // Larger PDFs fail at once with a reason, before extraction. The
          // ceiling is enrichment (about 1,000-1,400 pages fit its 900 s), not
          // ingestion (CLAUDE_HISTORY.md, 2026-12-15).
          MAX_PDF_PAGES: "1000",
        },
      }
    );

    // ─── Docker Lambda: Enrichment ────────────────────────────────────────────
    this.ragEnrichmentFunction = new lambda.DockerImageFunction(
      this,
      `${id}-ragEnrichmentFunction`,
      {
        code: lambda.DockerImageCode.fromImageAsset("./multimodal_rag_v2", {
          cmd: ["multimodal_rag_v2.enrichment.handler.handler"],
          platform: ecr_assets.Platform.LINUX_AMD64,
        }),
        architecture: lambda.Architecture.X86_64,
        memorySize: 2048,
        timeout: Duration.seconds(900),
        tracing: lambda.Tracing.ACTIVE,
        logGroup: makeLogGroup(`${id}-ragEnrichmentFunction`),
        vpc: vpc.vpc,
        functionName: `${id}-ragEnrichmentFunction`,
        role: ragEnrichmentRole,
        environment: {
          IR_BUCKET_NAME: this.irBucket.bucketName,
          EMBEDDING_CACHE_TABLE: this.embeddingCacheTable.tableName,
          ENRICHMENT_CACHE_TABLE: this.enrichmentCacheTable.tableName,
          DB_SECRET_ARN: db.secretPathUser.secretArn,
          DB_PROXY_ENDPOINT: db.rdsProxyEndpoint,
          REGION: this.region,
          // Parallel Titan v2 embedding calls per invocation. Measured at 4
          // workers: 2,130 calls/min (~9/s per worker, ~45 tokens each), 36%
          // of the account's 6,000 requests/min quota, which can't be raised
          // and is shared with chat retrieval (it embeds every student
          // question and silently drops course material when throttled;
          // prod chat uses <1%). 6 workers: ~55%, so one large upload fits
          // and two at once back off (CLAUDE_HISTORY.md, 2026-12-15).
          EMBED_CONCURRENCY: "6",
          // Vision descriptions per document (was 30): up to 300 images and
          // raster formulas, spread across the document, 12 at a time (~1.7 s
          // each, so ~420 calls/min: ~4% of Haiku 4.5's 10,000 requests/min and
          // ~20% of its 5M tokens/min, shared with chat). None starts after
          // 300 s, keeping enrichment inside its 900 s timeout. ~$0.0035 per
          // image (estimate) (CLAUDE_HISTORY.md, 2026-12-15).
          VISION_CAP: "300",
          VISION_CONCURRENCY: "12",
          VISION_TIME_BUDGET_SECONDS: "300",
        },
      }
    );

    // ─── Docker Lambda: Retrieval + Reasoning ─────────────────────────────────
    this.ragRetrievalFunction = new lambda.DockerImageFunction(
      this,
      `${id}-ragRetrievalFunction`,
      {
        code: lambda.DockerImageCode.fromImageAsset("./multimodal_rag_v2", {
          cmd: ["multimodal_rag_v2.retrieval.handler.handler"],
          platform: ecr_assets.Platform.LINUX_AMD64,
        }),
        architecture: lambda.Architecture.X86_64,
        memorySize: 1024,
        timeout: Duration.seconds(60),
        tracing: lambda.Tracing.ACTIVE,
        logGroup: makeLogGroup(`${id}-ragRetrievalFunction`),
        vpc: vpc.vpc,
        functionName: `${id}-ragRetrievalFunction`,
        role: ragRetrievalRole,
        environment: {
          EMBEDDING_CACHE_TABLE: this.embeddingCacheTable.tableName,
          DB_SECRET_ARN: db.secretPathUser.secretArn,
          DB_PROXY_ENDPOINT: db.rdsProxyEndpoint,
          IR_BUCKET_NAME: this.irBucket.bucketName,
          REGION: this.region,
          // Vision model ids injected from constants/bedrock.ts (single source of
          // truth): Haiku 4.5 for single-image escalation, Sonnet 4.5 for the
          // multi-image figure-comparison call. COMPARISON_VISION_MODEL_ID doubles
          // as the runtime kill-switch — repoint it to Haiku 4.5 to disable Sonnet.
          VISION_MODEL_ID: HAIKU_45.profileId,
          COMPARISON_VISION_MODEL_ID: SONNET_45.profileId,
          // Optimization feature flags — all enabled in every environment per
          // operator decision. Each remains instantly revertible: set a flag back
          // to "false" + redeploy. (Behavioral flags ideally pass the eval harness
          // in eval_harness/ before being relied on in prod.)
          QUERY_EMBEDDING_CACHE: "true", // #5: behavior-preserving (cached embeddings)
          RAG_RETURN_PASSAGES: "true", // #1: return passages + skip reasoning LLM (eliminates double generation)
          STRICT_IMAGE_ESCALATION: "true", // #9: gate vision escalation to explicit figure references
          // Cross-modal grounding: co-present a structured reference (table) + an
          // image in ONE Sonnet 4.5 vision call. Reuses the existing Sonnet grant/
          // env — no new IAM/model. Kill-switch: set "false" (or repoint
          // COMPARISON_VISION_MODEL_ID to Haiku 4.5) + redeploy.
          CROSS_MODAL_GROUNDING_ENABLED: "true",
          // Cross-modal explanation: sibling prompt family that INTERPRETS how a
          // table + image relate (vs. grounding's placement). Same Sonnet grant/env
          // — no new IAM/model. Same kill-switch.
          CROSS_MODAL_EXPLANATION_ENABLED: "true",
          // Tier-2 formula comparison: invoke math_compute for symbolic
          // equivalence. Absent/empty => formula comparison uses lexical Tier 1 only.
          MATH_COMPUTE_FUNCTION_NAME: `${id}-mathComputeFunction`,
        },
      }
    );

    // ─── S3 Event Notification → Ingestion Lambda (courses/ prefix) ───────────
    this.ragIngestionFunction.addEventSource(
      new lambdaEventSources.S3EventSource(this.irBucket, {
        events: [s3.EventType.OBJECT_CREATED],
        filters: [{ prefix: "courses/" }],
      })
    );

    // ─── Pipeline failures → processing_status 'failed' ───────────────────────
    // Marks a file 'failed', with a reason the wizard shows, when the pipeline
    // gives up on it. Same image, own handler. Two triggers:
    // - Ingestion: S3 invokes ingestion asynchronously. A crash the handler
    //   can't catch (out of memory, timeout) sends the event here (no retries)
    //   instead of leaving the file at 'ingesting' (CLAUDE_HISTORY.md, 2026-11-24).
    // - Enrichment: its dead-letter queue (3 failed attempts), which otherwise
    //   left the file at 'enriching' forever (CLAUDE_HISTORY.md, 2026-12-15).
    //   The DLQ's alarm counts messages received, since this empties it.
    // The name predates the enrichment trigger; renaming would replace the
    // function and its alarms.
    const ragIngestionFailureFunctionName = `${id}-ragIngestionFailureFunction`;
    const ragIngestionFailureRole = new iam.Role(this, `${id}-ragIngestionFailureRole`, {
      roleName: `${id}-ragIngestionFailureRole`,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      inlinePolicies: {
        ragIngestionFailurePolicy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
              resources: [
                `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${ragIngestionFailureFunctionName}:*`,
              ],
            }),
            // X-Ray — resource '*' acceptable (service does not support resource-level scoping)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["xray:PutTraceSegments", "xray:PutTelemetryRecords"],
              resources: ["*"],
            }),
            // Same DB access as ingestion: write processing_status via the proxy.
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["secretsmanager:GetSecretValue"],
              resources: [db.secretPathUser.secretArn],
            }),
            // EC2 VPC networking — resource '*' required by AWS for ENI operations
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "ec2:CreateNetworkInterface",
                "ec2:DescribeNetworkInterfaces",
                "ec2:DeleteNetworkInterface",
                "ec2:AssignPrivateIpAddresses",
                "ec2:UnassignPrivateIpAddresses",
              ],
              resources: ["*"],
            }),
            ...rdsDbConnectStatements(),
          ],
        }),
      },
    });

    this.ragIngestionFailureFunction = new lambda.DockerImageFunction(
      this,
      ragIngestionFailureFunctionName,
      {
        code: lambda.DockerImageCode.fromImageAsset("./multimodal_rag_v2", {
          cmd: ["multimodal_rag_v2.ingestion.failure_handler.handler"],
          platform: ecr_assets.Platform.LINUX_AMD64,
        }),
        architecture: lambda.Architecture.X86_64,
        memorySize: 256,
        timeout: Duration.seconds(30),
        tracing: lambda.Tracing.ACTIVE,
        logGroup: makeLogGroup(ragIngestionFailureFunctionName),
        vpc: vpc.vpc,
        functionName: ragIngestionFailureFunctionName,
        role: ragIngestionFailureRole,
        environment: {
          DB_SECRET_ARN: db.secretPathUser.secretArn,
          DB_PROXY_ENDPOINT: db.rdsProxyEndpoint,
          REGION: this.region,
        },
      }
    );

    // No retries. The handler catches its own errors and marks the file
    // 'failed', so only crashes it can't catch (timeout, out of memory) reach
    // Lambda's retry. Those repeat for the same file, and retrying them only
    // delayed the 'failed' status by two more full attempts (CLAUDE_HISTORY.md,
    // 2026-12-15). Throttles and Lambda service errors are still retried by
    // the async queue; this setting covers function errors only.
    this.ragIngestionFunction.configureAsyncInvoke({
      retryAttempts: 0,
      onFailure: new lambdaDestinations.LambdaDestination(this.ragIngestionFailureFunction),
    });

    this.ragIngestionFailureFunction.addEventSource(
      new lambdaEventSources.SqsEventSource(this.enrichmentDlq, {
        batchSize: 10,
        reportBatchItemFailures: true,
      })
    );

    // ─── SQS Event Source → Enrichment Lambda ─────────────────────────────────
    this.ragEnrichmentFunction.addEventSource(
      new lambdaEventSources.SqsEventSource(this.enrichmentQueue, {
        batchSize: 1,
        reportBatchItemFailures: true,
      })
    );

    // ─── Docker Lambda: Math Compute (SymPy) ────────────────────────────────
    const mathComputeRole = new iam.Role(this, `${id}-mathComputeRole`, {
      roleName: `${id}-mathComputeRole`,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      inlinePolicies: {
        mathComputePolicy: new iam.PolicyDocument({
          statements: [
            // CloudWatch Logs — scoped to specific log group
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
              resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${id}-mathComputeFunction:*`],
            }),
            // X-Ray — resource '*' acceptable
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["xray:PutTraceSegments", "xray:PutTelemetryRecords"],
              resources: ["*"],
            }),
          ],
        }),
      },
    });

    const mathComputeFunction = new lambda.DockerImageFunction(
      this,
      `${id}-mathComputeFunction`,
      {
        code: lambda.DockerImageCode.fromImageAsset("./math_compute", {
          platform: ecr_assets.Platform.LINUX_AMD64,
        }),
        architecture: lambda.Architecture.X86_64,
        memorySize: 256,
        timeout: Duration.seconds(30),
        tracing: lambda.Tracing.ACTIVE,
        logGroup: makeLogGroup(`${id}-mathComputeFunction`),
        functionName: `${id}-mathComputeFunction`,
        role: mathComputeRole,
        environment: {
          REGION: this.region,
        },
      }
    );

    // ─── DynamoDB: Session_State_Table (Chatbot V2 learning session state) ────
    this.sessionStateTable = new dynamodb.Table(this, `${id}-sessionStateTable`, {
      tableName: `${id}-sessionStateTable`,
      partitionKey: {
        name: "session_id",
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      deletionProtection: true, // Security Hub DynamoDB.6
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ─── DynamoDB: chat turns per user per hour (security review M3) ──────────
    // One item per user per clock hour (chatbot_v2/src/rate_limit.py). Items
    // expire through TTL, so the table stays a few hundred items at most.
    const chatRateLimitTable = new dynamodb.Table(this, `${id}-chatRateLimitTable`, {
      tableName: `${id}-chatRateLimitTable`,
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expires_at",
      deletionProtection: true, // Security Hub DynamoDB.6
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ─── IAM Role: Chatbot V2 Lambda ──────────────────────────────────────────
    // ─── SQS: RDS Projection Queue (#8 — async UI-history projection) ─────────
    // chatbotV2 enqueues here when ASYNC_RDS_PROJECTION is on; a dedicated
    // consumer Lambda writes the relational projection off the response path.
    const rdsProjectionDlq = new sqs.Queue(this, `${id}-rdsProjectionDlq`, {
      queueName: `${id}-rdsProjectionDlq`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const rdsProjectionQueue = new sqs.Queue(this, `${id}-rdsProjectionQueue`, {
      queueName: `${id}-rdsProjectionQueue`,
      visibilityTimeout: Duration.seconds(120),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      deadLetterQueue: { queue: rdsProjectionDlq, maxReceiveCount: 3 },
    });

    const chatbotV2Role = new iam.Role(this, `${id}-chatbotV2Role`, {
      roleName: `${id}-chatbotV2Role`,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      inlinePolicies: {
        chatbotV2Policy: new iam.PolicyDocument({
          statements: [
            // Bedrock InvokeModel — Claude Sonnet 4.5 (generation) + Claude Haiku 4.5
            // (evaluation), both via Geo-US cross-Region inference profiles.
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "bedrock:InvokeModel",
                "bedrock:InvokeModelWithResponseStream",
              ],
              resources: [
                ...crisInvokeResources(SONNET_45, this.region, this.account),
                ...crisInvokeResources(HAIKU_45, this.region, this.account),
              ],
            }),
            // Bedrock ApplyGuardrail — required when invoking the model WITH a
            // guardrail (guardrailIdentifier/Version passed to
            // InvokeModelWithResponseStream). Without this, the streamed call
            // fails with AccessDeniedException on bedrock:ApplyGuardrail.
            // The guardrail is created in ApiGatewayStack (which depends on this
            // stack) and its id is resolved at runtime via SSM, so the concrete
            // guardrail ARN is not available at synth here — and a cross-stack
            // grant would create a circular stack dependency. Scope to this
            // account+region's guardrails (documented wildcard on the id only).
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["bedrock:ApplyGuardrail"],
              resources: [
                `arn:aws:bedrock:${this.region}:${this.account}:guardrail/*`,
              ],
            }),
            // Lambda InvokeFunction — ragRetrievalFunction only
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["lambda:InvokeFunction"],
              resources: [this.ragRetrievalFunction.functionArn, mathComputeFunction.functionArn],
            }),
            // DynamoDB data ops — Session_State_Table (full CRUD)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "dynamodb:GetItem",
                "dynamodb:PutItem",
                "dynamodb:UpdateItem",
              ],
              resources: [this.sessionStateTable.tableArn],
            }),
            // DynamoDB — per-user turn counter (conditional increment only)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [chatRateLimitTable.tableArn],
            }),
            // DynamoDB data ops — Chat_History_Table (read + write)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "dynamodb:GetItem",
                "dynamodb:PutItem",
                "dynamodb:UpdateItem",
                "dynamodb:Query",
              ],
              resources: [
                `arn:aws:dynamodb:${this.region}:${this.account}:table/DynamoDB-Conversation-Table`,
              ],
            }),
            // No DynamoDB management actions: the conversation table is managed
            // by CloudFormation and the code never creates or lists tables
            // (security review L5).
            // Secrets Manager — DB secret (specific ARN)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["secretsmanager:GetSecretValue"],
              resources: [db.secretPathUser.secretArn],
            }),
            // SQS SendMessage — RDS projection queue (#8 async projection enqueue)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["sqs:SendMessage"],
              resources: [rdsProjectionQueue.queueArn],
            }),
            // SSM — guardrail + AppSync URL params (scoped to this environment's path)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["ssm:GetParameter"],
              resources: [
                `arn:aws:ssm:${this.region}:${this.account}:parameter/AILA/${environment}/*`,
              ],
            }),
            // EC2 VPC networking — resource '*' required by AWS for ENI operations
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "ec2:CreateNetworkInterface",
                "ec2:DescribeNetworkInterfaces",
                "ec2:DeleteNetworkInterface",
                "ec2:AssignPrivateIpAddresses",
                "ec2:UnassignPrivateIpAddresses",
              ],
              resources: ["*"],
            }),
            ...rdsDbConnectStatements(),
            // CloudWatch Logs — scoped to chatbotV2Function log group
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "logs:CreateLogStream",
                "logs:PutLogEvents",
              ],
              resources: [
                `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${id}-chatbotV2Function:*`,
              ],
            }),
            // X-Ray — resource '*' acceptable (service does not support resource-level scoping)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "xray:PutTraceSegments",
                "xray:PutTelemetryRecords",
              ],
              resources: ["*"],
            }),
            // AppSync GraphQL mutations (sendChatChunk)
            // TODO: Scope to specific AppSync API ID once cross-stack reference is wired
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["appsync:GraphQL"],
              resources: [
                `arn:aws:appsync:${this.region}:${this.account}:apis/*/types/Mutation/fields/sendChatChunk`,
              ],
            }),
            // AWS Marketplace — for Anthropic model first-time subscription
            // Resource '*' required: Marketplace actions do not support resource-level permissions
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "aws-marketplace:Subscribe",
                "aws-marketplace:Unsubscribe",
                "aws-marketplace:ViewSubscriptions",
              ],
              resources: ["*"],
            }),
          ],
        }),
      },
    });

    // ─── Docker Lambda: Chatbot V2 ───────────────────────────────────────────
    // Diagnostic toggle (DEV-ONLY): when `-c streamGuardrailDisabled=true` is
    // passed at deploy time, detach the Bedrock guardrail from the streaming
    // generation call to measure its time-to-first-token cost (see
    // chatbot_v2/src/flags.py STREAM_GUARDRAIL_DISABLED). While on, streamed
    // output is UNFILTERED, so the flag is hard-gated: the context value is
    // ignored in prod and STREAM_GUARDRAIL_DISABLED is always "false" there.
    const streamGuardrailDisabled =
      !isProd &&
      (this.node.tryGetContext("streamGuardrailDisabled") === true ||
        this.node.tryGetContext("streamGuardrailDisabled") === "true");
    this.chatbotV2Function = new lambda.DockerImageFunction(
      this,
      `${id}-chatbotV2Function`,
      {
        code: lambda.DockerImageCode.fromImageAsset("./chatbot_v2", {
          platform: ecr_assets.Platform.LINUX_AMD64,
        }),
        architecture: lambda.Architecture.X86_64,
        memorySize: 1024,
        timeout: Duration.seconds(120),
        tracing: lambda.Tracing.ACTIVE,
        logGroup: makeLogGroup(`${id}-chatbotV2Function`),
        functionName: `${id}-chatbotV2Function`,
        // Security review M3: cap the chatbot's share of account concurrency
        // (prod only; see EnvironmentSizing.chatbotReservedConcurrency).
        reservedConcurrentExecutions: sizingFor(environment).chatbotReservedConcurrency,
        role: chatbotV2Role,
        vpc: vpc.vpc,
        environment: {
          REGION: this.region,
          RAG_RETRIEVAL_FUNCTION_ARN: this.ragRetrievalFunction.functionArn,
          MATH_COMPUTE_FUNCTION_ARN: mathComputeFunction.functionArn,
          ENABLE_CROSS_MODULE_REFERENCING: "true", // runtime kill switch; set "false" to revert to module_id-only scoping
          SESSION_STATE_TABLE: this.sessionStateTable.tableName,
          // Per-user chat turn limit (security review M3).
          CHAT_RATE_LIMIT_TABLE: chatRateLimitTable.tableName,
          CHAT_TURNS_PER_HOUR: "100",
          CHAT_HISTORY_TABLE: "DynamoDB-Conversation-Table", // TODO: pass from ApiGatewayStack or use env var pattern
          DB_SECRET_ARN: db.secretPathUser.secretArn,
          DB_PROXY_ENDPOINT: db.rdsProxyEndpoint,
          // Resolved at runtime from SSM. The AppSync API and guardrail params are
          // created in ApiGatewayStack (which depends on this stack), so they are
          // referenced by deterministic parameter name rather than passed directly —
          // a direct reference would create a circular cross-stack dependency.
          APPSYNC_API_URL_PARAM: `/AILA/${environment}/AppSyncApiUrl`,
          GUARDRAIL_ID_PARAM: `/AILA/${environment}/GuardrailId`,
          GUARDRAIL_VERSION_PARAM: `/AILA/${environment}/GuardrailVersion`,
          // Optimization feature flags — all enabled in every environment per
          // operator decision. #11 is a safety-posture change (fail closed on a
          // guardrail service error instead of retrying ungated). Each remains
          // instantly revertible: set a flag back to "false" + redeploy.
          CACHE_MODULE_METADATA: "true", // #10: behavior-preserving (cached per-module metadata)
          PARALLEL_EVAL_RETRIEVAL: "true", // #7: run evaluation + retrieval concurrently
          GUARDRAIL_FAIL_CLOSED: "true", // #11: fail closed on guardrail service error (safer posture)
          ASYNC_RDS_PROJECTION: "true", // #8: offload RDS projection to the SQS consumer
          // Rollout flag. ConverseStream + async-guardrail generation (the
          // measured ~6.8s guardrail-TTFT win). Dev-first rollout completed:
          // validated in dev (TTFT + blocked-topic intervention) and promoted to
          // prod on 2026-07-13, so it is now ON in every environment. Set to
          // "false" + redeploy to fully revert to the InvokeModel +
          // synchronous-guardrail path (known-good, instant, no data migration).
          USE_CONVERSE_STREAMING: "true",
          RDS_PROJECTION_QUEUE_URL: rdsProjectionQueue.queueUrl,
          // DEV-ONLY diagnostic (default "false"): detach the guardrail from the
          // streaming call to measure its TTFT contribution. Forced "false" in
          // prod (the -c streamGuardrailDisabled context flag is ignored there),
          // so production output is never streamed unfiltered.
          STREAM_GUARDRAIL_DISABLED: String(streamGuardrailDisabled),
        },
      }
    );

    // Override logical ID so OpenAPI spec can reference this Lambda via Fn::Sub
    const cfnChatbotV2Function = this.chatbotV2Function.node
      .defaultChild as lambda.CfnFunction;
    cfnChatbotV2Function.overrideLogicalId("chatbotV2Function");

    // Grant API Gateway permission to invoke this Lambda
    // sourceArn uses wildcard for the API Gateway resource since the API is in a different stack
    this.chatbotV2Function.addPermission("AllowApiGatewayInvoke", {
      principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
      action: "lambda:InvokeFunction",
      sourceArn: `arn:aws:execute-api:${this.region}:${this.account}:*/*/POST/student/chatbot-v2`,
    });

    // ─── IAM Role: RDS Projection Consumer Lambda (#8) ────────────────────────
    // Minimal: write the relational projection (Secrets + RDS Proxy via VPC) and
    // consume from the projection queue. No Bedrock/S3/DynamoDB/Cognito.
    const rdsProjectionConsumerRole = new iam.Role(this, `${id}-rdsProjectionConsumerRole`, {
      roleName: `${id}-rdsProjectionConsumerRole`,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      inlinePolicies: {
        rdsProjectionConsumerPolicy: new iam.PolicyDocument({
          statements: [
            // Secrets Manager — DB secret (specific ARN)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["secretsmanager:GetSecretValue"],
              resources: [db.secretPathUser.secretArn],
            }),
            // EC2 VPC networking — resource '*' required by AWS for ENI operations
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "ec2:CreateNetworkInterface",
                "ec2:DescribeNetworkInterfaces",
                "ec2:DeleteNetworkInterface",
                "ec2:AssignPrivateIpAddresses",
                "ec2:UnassignPrivateIpAddresses",
              ],
              resources: ["*"],
            }),
            ...rdsDbConnectStatements(),
            // CloudWatch Logs — scoped to consumer function log group
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "logs:CreateLogStream",
                "logs:PutLogEvents",
              ],
              resources: [
                `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${id}-rdsProjectionConsumerFunction:*`,
              ],
            }),
            // X-Ray — resource '*' acceptable (no resource-level scoping)
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ["xray:PutTraceSegments", "xray:PutTelemetryRecords"],
              resources: ["*"],
            }),
            // SQS consume — RDS projection queue
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                "sqs:ReceiveMessage",
                "sqs:DeleteMessage",
                "sqs:GetQueueAttributes",
              ],
              resources: [rdsProjectionQueue.queueArn],
            }),
          ],
        }),
      },
    });

    // Reuses the chatbot_v2 image (psycopg2 + rds_projection) with a different CMD.
    const rdsProjectionConsumerFunction = new lambda.DockerImageFunction(
      this,
      `${id}-rdsProjectionConsumerFunction`,
      {
        code: lambda.DockerImageCode.fromImageAsset("./chatbot_v2", {
          cmd: ["rds_projection_consumer.handler"],
          platform: ecr_assets.Platform.LINUX_AMD64,
        }),
        architecture: lambda.Architecture.X86_64,
        memorySize: 256,
        timeout: Duration.seconds(60),
        tracing: lambda.Tracing.ACTIVE,
        logGroup: makeLogGroup(`${id}-rdsProjectionConsumerFunction`),
        functionName: `${id}-rdsProjectionConsumerFunction`,
        role: rdsProjectionConsumerRole,
        vpc: vpc.vpc,
        environment: {
          REGION: this.region,
          DB_SECRET_ARN: db.secretPathUser.secretArn,
          DB_PROXY_ENDPOINT: db.rdsProxyEndpoint,
        },
      }
    );

    rdsProjectionConsumerFunction.addEventSource(
      new lambdaEventSources.SqsEventSource(rdsProjectionQueue, { batchSize: 10 })
    );

    // ─── Daily keep-warm pings (see lib/warmup.ts) ───────────────────────────
    addDailyWarmup(this, "ragIngestion", this.ragIngestionFunction);
    addDailyWarmup(this, "ragIngestionFailure", this.ragIngestionFailureFunction);
    addDailyWarmup(this, "ragEnrichment", this.ragEnrichmentFunction);
    addDailyWarmup(this, "ragRetrieval", this.ragRetrievalFunction);
    addDailyWarmup(this, "chatbotV2", this.chatbotV2Function);
    addDailyWarmup(this, "mathCompute", mathComputeFunction);
    addDailyWarmup(this, "rdsProjectionConsumer", rdsProjectionConsumerFunction);

    // Export the Lambda ARN for cross-stack reference (used by ApiGatewayStack OpenAPI spec)
    new cdk.CfnOutput(this, "ChatbotV2FunctionArn", {
      value: this.chatbotV2Function.functionArn,
      exportName: `${id}-chatbotV2FunctionArn`,
    });
  }
}
