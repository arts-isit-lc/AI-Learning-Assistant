# Project History

Durable architectural decisions and technical findings. Append new entries; when a decision changes, add a new entry explaining why rather than editing the old one.

## 2026-10-26 — Node.js runtime upgraded from 22 to 24

**Decision:** All Node.js Lambda functions and the two Node layers (`aws-jwt-verify`, `postgres`) moved from `nodejs22.x` to `nodejs24.x`. The Amplify frontend build (`nvm install 24`) and `frontend/.nvmrc` moved to Node 24 as well. The `postgres` layer was rebuilt with `postgres@3.4.9` (previously 3.2.4, from 2022).

**Why:** Prompted by the Node.js October 21, 2026 security release (CVE-2026-111497, a Brotli decoder RCE, plus 9 others). The app was not directly exposed: no Lambda code uses `zlib`/Brotli, `dns`, `tls`, built-in `fetch`, or the permission model, and the Lambda runtime is AWS-managed (auto-patched). Node 22 (patched in 22.23.4) would have been sufficient for the CVE. The upgrade was done as hygiene ahead of Node 22's end of life (April 2027) and to align the cloud runtime with local development, which already ran Node 24.

**Compatibility checks done:**
- `nodejs24.x` on Lambda does not support callback-style handlers. All Node handlers are `async (event)`, and none use `context.done/succeed/fail`.
- No deprecated or removed APIs (`url.parse`, `new Buffer()`, etc.) are used. No npm dependency declares an engine range that excludes Node 24.
- `postgres` `ssl: 'require'` has the same semantics in 3.2.4 and 3.4.9 (TLS without certificate verification). The new `sslnegotiation` option defaults to the previous behaviour.

**Residual risk:** OpenSSL 3.5 in Node 24 has stricter TLS defaults. The RDS Proxy connection is the most likely place for a surprise, so verify DB-backed endpoints after deploying to dev.

**Rollback:** Revert the runtime constants in `cdk/lib/api-gateway-stack.ts` (and the Amplify `nvm` lines) and redeploy.

## 2026-10-26 — Finding: idle RAG Lambdas delay the first upload by about 15 minutes

**Symptom:** In dev, the first upload after a long idle period stuck at "Reading document" (`ingesting`) and the wizard then showed "Timed out". The upload completed about 15 minutes later without intervention. This was not caused by the Node 24 upgrade: `AILA-MultimodalRagStack` was not part of that deploy, and the pipeline is Python.

**Root cause (from CloudTrail, SQS and Lambda metrics):** The container-image functions `ragIngestionFunction` and `ragEnrichmentFunction` had not been invoked for 52 days, and Lambda had made them **Inactive**. On the next trigger, the Lambda service re-pulled the image from ECR to reactivate the function (CloudTrail: `ecr:BatchGetImage` / `GetDownloadUrlForLayer` by `lambda.amazonaws.com`), and that first invocation attempt failed.
- **Ingestion** (S3 → async invoke): Lambda's async retry absorbed the failure. It started 31 s after the upload (`AsyncEventAge` = 31,316 ms).
- **Enrichment** (SQS event source): the poller had already received the message (SQS `NumberOfMessagesReceived` at 17:40), so it stayed in flight until the queue's **900 s visibility timeout** expired. The retry at 17:55:49 succeeded in 22.7 s. There were no Invocations, and no log stream was written for the first attempt.

**Same cause, chatbot (18:03 UTC):** The first chat request after the idle period returned an API Gateway 5XX. `chatbotV2Function` had an Errors datapoint but no Invocations, and CloudTrail shows its image (`sha256:14f7482d766e…`) being re-pulled at 18:03:20. The Node 24 authorizer, `studentFunction` and AppSync `AuthHandler` all ran without errors. At that point Lambda reported `State: Inactive` for `ragRetrievalFunction`, `mathComputeFunction`, `rdsProjectionConsumerFunction`, `SQSTriggerDockerFunc` and `TextGenLambdaDockerFunc`. The chatbot calls retrieval and math synchronously, and `retrieval_client.py` returns `None` on any exception, so an Inactive retrieval function silently produces an answer without course material instead of an error. Every container-image Lambda is affected, not only the RAG pipeline. `aws lambda get-function-configuration --query State` shows the state directly.

**Constraints:** The enrichment queue's visibility timeout cannot be shorter than the function's 900 s timeout (an AWS requirement for SQS event sources). The wizard's 300 s polling limit (`POLLING_TIMEOUT_SECONDS`) is shorter than this worst case, so the UI reports "Timed out" while processing is still pending.

## 2026-10-26 — Decision: daily keep-warm ping for all container-image Lambdas

**Decision:** Each container-image Lambda gets its own EventBridge rule (`rate(1 day)`) that invokes it with `{"warmup": true}`: ingestion, enrichment, retrieval, chatbotV2, mathCompute, rdsProjectionConsumer and SQSTriggerDockerFunc. Each handler returns `{"warmup": True}` on that flag before any I/O. The helper is `addDailyWarmup` in `cdk/lib/warmup.ts`.

**Why:** It fixes the idle-Inactive failures described in the finding above, and covers both the asynchronous pipeline and the synchronous chatbot path.

**Choices:**
- *Daily rather than weekly:* AWS does not publish the idle threshold ("several weeks"), so daily leaves a wide margin. The cost is about 210 short invocations per month across the 7 functions.
- *One rule per function:* EventBridge allows at most 5 targets per rule, and separate rules let one schedule be disabled on its own.
- *Explicit flag rather than relying on empty-event behaviour:* `sqsTrigger` raises `ValueError` without `Records`, and ingestion logs a misleading warning.
- *TextGenLambdaDockerFunc excluded:* it has no route in the OpenAPI definition and has never been invoked. It is likely dead code, and `test/warmup-schedule.test.ts` documents the exclusion.

**Alternatives considered:**
- (A) Only make the wizard tolerate long waits: hides the problem and leaves the chatbot failing.
- (C) Shorten the enrichment timeout and visibility timeout to about 300 s: risks failing large documents and does nothing for synchronous callers.
- Provisioned concurrency: removes cold starts entirely, but costs continuously for a problem that only needs occasional invocations.

## 2026-10-26 — Finding: container images don't pick up dependency fixes unless forced

**Finding:** Auditing `requirements.txt` is not enough. The deployed images had 99 known vulnerabilities while the requirements files audited clean.
- **Docker layer cache:** the `pip install` layer is reused until `requirements.txt` changes, and `FROM public.ecr.aws/lambda/python:3.11` uses whatever base image is cached locally (it was six months old). Unpinned transitive dependencies (certifi, urllib3, pillow) therefore never update.
- **AL2 wheel ceiling:** the `python:3.11` image is Amazon Linux 2 (glibc 2.26). Packages that ship only `manylinux_2_28` wheels get resolved to their last compatible version, silently and with no error. Pillow stayed at 12.2.0 this way, the same issue as the numpy 1.26.4 pin.

**Decision:** Add explicit `>=` security floors for vulnerable transitive dependencies in each image's `requirements.txt`. This busts the pip cache and stops silent downgrades. Install `zlib-devel`/`libjpeg-turbo-devel` in the RAG image so Pillow ≥ 13 builds from source on AL2. Run `docker pull` on the base image before deploying.

**How to audit an image:** `docker run --entrypoint pip <image> freeze > f.txt` then `pip-audit -r f.txt --no-deps --disable-pip`.

**Long-term:** migrating to `python3.12`+ (AL2023, glibc 2.34) removes the wheel ceiling and AL2's end-of-life patch limits. Lambda deprecates `python3.11` on 2027-06-30. See `docs/security-dependency-audit.md` (2026-10-26).

## 2026-10-26 — Decision: remove TextGenLambdaDockerFunc (V1 chatbot)

**Decision:** Delete `TextGenLambdaDockerFunc` and `cdk/text_generation/`. It had no API route, and CloudWatch showed no invocations in dev or prod. Its image carried 25 known vulnerabilities (langchain, aiohttp, …). Removing it was preferred over patching dead code.

**Kept on purpose:**
- `TextGenGuardrail` / `TextGenGuardrailVersion` and the `/AILA/<env>/Guardrail*` SSM parameters. Chatbot V2 uses them. Renaming the guardrail would replace the resource, so the legacy name stays.
- The SSM parameters `TableName`, `BedrockLLM` and `EmbeddingModel`. Other Lambdas read them by name at runtime.

**Observability moved to the live chatbot.** TextGen held the only email-paging Lambda alarm and the guardrail-failure metric filter, so the real chatbot had neither. Both now target `chatbotV2Function`, and its filter matches the messages `chatbot_v2/src/guardrails.py` actually logs. `ObservabilityStack` now throws at synth time if chatbotV2 is missing, instead of falling back to `containerLambdaNames[0]`. The tests had been passing through that fallback, against SQSTrigger's log group.

**Known gap (follow-up):** `DynamoDB-Conversation-Table` (chat history for chatbotV2 and DeleteLastMessage) was created at runtime by TextGen's code (`create_table`) and is not managed by CloudFormation. Existing environments already have it, but a brand-new environment would not. Bringing it under CDK needs a CloudFormation resource import in each existing environment.

**Also noted:** the other `MultimodalRagStack` functions (ingestion, enrichment, retrieval, math, rdsProjection) are still not covered by ObservabilityStack.

## 2026-10-26 — Decision: monitor the RAG pipeline in ObservabilityStack

Closes the gap noted in the TextGen removal entry. `ApiGatewayStack.lambdaFunctionInfos` now lists every `MultimodalRagStack` container function by its deterministic name (`<rag stack id>-<fn>`), which avoids cross-stack exports. A test (`rag-observability.test.ts`) fails if a new RAG image function is not listed.
- **Tier 1 (error rate, duration, throttle):** `ragRetrievalFunction`. The chatbot swallows retrieval failures (`retrieval_client.py` returns `None`) and answers without course material, so its errors are otherwise invisible.
- **Tier 2 (error rate only):** ingestion, enrichment, mathCompute, rdsProjectionConsumer.
- **Email:** only chatbotV2's critical error rate pages directly. RAG critical alarms go to the Warning topic, but they count toward the `SystemHealthCritical` composite (2 of 3 subsystems), whose rule resolves to about 5.4k of the 10,240-character limit.
- **DLQs:** `enrichmentDlq` and `rdsProjectionDlq` get critical, emailing depth alarms (`extraDlqNames` prop), matching the existing messages DLQ.

## 2026-10-26 — Decision: migrate all Python Lambdas to Python 3.12 (Amazon Linux 2023)

**Decision:** 9 zip Lambdas (`Runtime.PYTHON_3_12`) and the four container images (`public.ecr.aws/lambda/python:3.12`) move off Python 3.11 / AL2. AL2 reached EOL on 2026-06-30 and Lambda deprecates `python3.11` on 2027-06-30; `python3.12` is supported until 2028-10-31.

**Why 3.12 and not 3.13:** the `AWSLambdaPowertoolsPythonV2:78` layer used by the zip Lambdas supports runtimes only up to `python3.12`. 3.13 would also require migrating to Powertools V3. The numpy 1.26.4 pin (matched with math_compute) also has no cp313 wheels.

**What changed with it:**
- The `psycopg2` layer must match the runtime. It contains a CPython-specific extension (`_psycopg.cpython-3XX-…so`) under `python/lib/python3.X/site-packages`, so a 3.11 layer fails `import psycopg2` on 3.12. It was rebuilt as `layers/psycopg2-py312.zip` (psycopg2-binary 2.9.11, pinned in `build_layer_x86.sh`). Rebuild it whenever the Python runtime changes.
- The container images no longer install `gcc`/`*-devel` packages. On glibc 2.34 every dependency installs from a manylinux wheel, so the Pillow source build and its headers are gone. Images shrank from about 550–610 MB to about 200–260 MB.
- The numpy 1.26.4 pin no longer has an AL2 reason. It stays, matched with math_compute, until both are raised together.

**Note:** `cdk/lambda/getPresignedURL/` is not deployed by any stack; `generatePreSignedURL` is the live one. CDK's own `BucketNotificationsHandler` runs on a runtime CDK chooses (`python3.13` in 2.273).

**Verification:** every zip handler imports in the real `lambda/python:3.12` image with the new layer at `/opt`; all four images build and pass `pip-audit` (0 vulnerabilities); all 7 container handlers were invoked via the RIE; the Python suites pass on 3.12.

## 2026-10-26 — Decision: bring DynamoDB-Conversation-Table under CloudFormation via import

Resolves the gap from the TextGen removal. `ApiGatewayStack` defines the table (logical ID `ConversationTable`, `RemovalPolicy.RETAIN`) with properties matching the live table exactly (SessionId string key, PAY_PER_REQUEST, AWS-owned encryption, no PITR/streams/TTL). Existing environments run `cdk import` per `docs/guides/conversation-table-import.md`; new environments create it.

**Constraints that shaped it:**
- `cdk import` only runs when the import is the stack's *only* change. The change therefore lives on its own branch (`feat/conversation-table-import`) until every existing environment is imported. Deploying it unimported makes CloudFormation try to *create* the table and fail ("already exists"). The table name, SSM parameter and IAM ARNs stay literal so the import diff is just the table.
- An import doesn't apply tags, and the app-wide `app` tag would otherwise show as permanent drift. The runbook tags the live table before importing.
- **Possible follow-ups:** enable PITR on the chat history table (a template change once imported); `CHAT_HISTORY_TABLE` in `multimodal-rag-stack.ts` still hard-codes the name.

## 2026-10-26 — Decision: import the conversation table with `cdk deploy --import-existing-resources`

Changes how the previous entry imports the table. The table definition is already on `dev` alongside other changes, so `cdk import` (which requires the import to be the stack's only change) would have needed a temporary branch with the table reverted, a deploy of that, then the import. Instead, existing environments tag the table and run a normal deploy with `--import-existing-resources` (supported by the pinned CLI, 2.1145.0). CloudFormation adopts the existing named table in the same change set as the other updates. See `docs/guides/conversation-table-import.md`.

**Caveats:** not yet exercised on this stack (dev was imported with `cdk import`). The flag applies to every stack in `--all`, so any other unmanaged resource with a matching fixed name is adopted as well. A failure rolls back; the table is `Retain` and an import never touches its data. `cdk import` remains documented as the alternative.

## 2026-10-27 — Finding: prod rollout of the 2026-10-26 release, including the conversation table import

The `--import-existing-resources` approach from the previous entry worked in prod. `ConversationTable` went `IMPORT_COMPLETE`, then CloudFormation applied the stack tags. Drift is `IN_SYNC`, the item count is unchanged (748), and a follow-up `cdk diff` shows 0 differences across all 7 stacks.

**Order that worked:** back up the table → verify its properties and tag it → `cdk deploy AILA-DBFlowStack --exclusively` (drops DBFlow's import of ApiGatewayStack's psycopg2 layer export) → `npm run deploy:prod -- --import-existing-resources` → rebuild the Amplify `main` branch so it builds on the Node 24 build spec.

**Findings for future prod deploys:**
- `cdk diff <stack> --import-existing-resources` builds the same import change set as the deploy, without executing it. It shows `[←] … import`, so an import can be checked against prod before deploying. A plain `cdk diff` fails CloudFormation early validation with `NAME_CONFLICT` ("already exists") for the same template.
- The pinned CDK CLI (2.1145.0) doesn't resolve the account from `AWS_PROFILE` with the SSO profile ("Unable to resolve AWS account"). Use `eval "$(aws configure export-credentials --profile <p> --format env)"` and unset `AWS_PROFILE`.
- `cdk diff` no longer accepts `--all` (it warns and diffs every stack anyway); `cdk deploy --all` still works.
- In prod, `AILA-DatabaseStack` had been in `UPDATE_ROLLBACK_COMPLETE` since 2026-09-02 (blocked export in use by ObservabilityStack). This release's DatabaseStack change (proxy target group tags) deployed cleanly.
- Test files without an `import`/`export` are global scripts, and ts-jest fails with duplicate identifiers when two of them run in the same worker. This is intermittent, depending on how Jest assigns files to workers. Fixed by adding `export {};` to `access-control`, `student-course` and `user-provisioning-triggers`; `cdk/test` has other script-style files without shared names.

## 2026-11-18 — Finding: database timestamps are UTC (prod verified)

Most timestamp columns are `timestamp` without a time zone (`time_sent`, `last_accessed`, `last_sign_in`, `time_enroled`, `time_uploaded`, `time_account_created`, `User_Engagement_Log.timestamp`). Only `Course_Modules.created_at`/`updated_at` and `Module_Files.last_processed_at` are `timestamptz`. The naive columns hold UTC because the server clock is UTC and nothing changes it: no app code sets a session time zone, and the chatbot's own `time_sent` uses `_utc_now_iso()`.

**Verified in prod:** the parameter group's `timezone` is `UTC` with source `system` (never modified). `pg_db_role_setting` has no time zone override for any app role (only the AWS-internal `rdsadmin`). The latest `Messages.time_sent` matched `now() AT TIME ZONE 'UTC'`, not Pacific time. Dev not checked.

**Implications:** UTC holds only by convention. Setting `timezone` in the parameter group or on a role would silently mix zones in the naive columns. `postgres.js` reads naive values in the process's local zone, which is correct on Lambda (UTC) but shifts them when run on a laptop. Treat naive values as UTC in exports and ad-hoc queries. Migrating to `timestamptz` (`USING col AT TIME ZONE 'UTC'`) would make this enforced rather than assumed.

## 2026-11-19 — Finding: AWS cost structure, dev DB drift, and Secrets Manager call source

From Cost Explorer (usage types, October 2026) and read-only checks in both accounts. Full plan: `AWS_COST_OPTIMIZATION_PLAN.md`.

**Cost structure:**
- **RDS Proxy is billed at a 2-vCPU minimum per proxy** (4,464 vCPU-h, $71.42 a month for the three proxies), whatever the instance size or load. That's the same in dev (`t3.micro`) as in prod. One proxy can hold all three secrets.
- **The "Amazon Virtual Private Cloud" line includes UBC's idle ca-west-1 Transit Gateway attachment** ($44.64), in both accounts. OCELIA's own VPC cost is the endpoints ($32.74) and the NAT IPv4 address ($3.72).
- **The NAT Gateway bills under "EC2 – Other"** ($37.20 an hour, data under $0.05).
- **CloudWatch's cost is mostly alarms** (86 alarms, $8.57) plus one dashboard beyond the free 3 ($3). API Gateway detailed metrics and flow logs cost almost nothing.

**Dev DB drift (template vs live):** `MultiAZ` false → **true**, AZ 1a → 1b (failed over), `EnableIAMDatabaseAuthentication` true → false, plus an extra 5432 ingress rule from the leftover `temp-pg-dump-sg` (from the data-export procedure, now unattached). No CloudTrail record in the 90-day window, so this predates 2026-08-21. **Prod `AILA-DatabaseStack` has no drift.** Because the template already says `MultiAZ: false`, a CDK deploy won't revert it. Use `modify-db-instance --no-multi-az`. Don't change `AvailabilityZone` in CDK to match, because that replaces the instance. Drift detection always fails on the three proxy target groups (`dBProxyName` null, from the `TargetGroupName` override), so it reports `DETECTION_FAILED` even when the rest is clean.

**Secrets Manager calls come from RDS Proxy, not the app:** `GetSecretValue` by `rds.amazonaws.com` is 100% of calls in dev and 91% in prod (each proxy polls about every 35 s, ~230k calls a month). Caching secrets in Lambdas helps latency, not cost.

## 2026-11-19 — Decision: single-AZ prod database, database rebuild allowed, dev same infrastructure at smaller sizes

Team decisions for `AWS_COST_OPTIMIZATION_PLAN.md`:
- **Prod runs single-AZ.** The team accepts ~5–10 min of downtime for patching (in a Sunday 10:00 UTC maintenance window), and ~30–60 min plus up to ~5 min of data loss if a whole AZ fails. Performance doesn't change. Saves ~$72/mo on the current instance. Multi-AZ can be turned back on online if this changes.
- **The database may be dropped and recreated to resize it.** RDS can't shrink allocated storage (100 GB, for a database expected to be a few GB), and the 2025 attempt (CO-7) failed on cross-stack exports. The plan replaces only the instance and copies the data with `pg_dump`/`pg_restore` in a write freeze. Data loss isn't part of it. What makes this possible is a **standalone** `rds.DatabaseProxy`: `dbInstance.addProxy` makes proxies children of the instance, so replacing the instance would change their exported endpoints. Other references to repoint (with old exports pinned via `exportValue`): `instanceIdentifier` (ObservabilityStack), `instanceResourceId` (MultimodalRagStack IAM, proxy role), and the admin secret name (owned by the instance construct, so it needs a new name).
- **Dev keeps the same infrastructure as prod, only smaller** (DB class, NAT instance size, warning-tier alarms). This rejects dev-only removals of WAF, monitoring or the proxy, because dev is where prod changes are rehearsed. Sizes go in one per-environment profile so that a size difference can't become a missing resource.

**Alternatives considered:** RDS Blue/Green to shrink storage (its interaction with RDS Proxy and CloudFormation is untested); full stack teardown (would destroy the Cognito user pool and buckets); removing WAF and alarms from dev (rejected by the "same infrastructure" decision).

## 2026-11-19 — Finding: PostgreSQL version pin, Extended Support enrollment, storage use, and the cost of RDS Proxy polling

- **The CDK pin `PostgresEngineVersion.VER_16_10` is no longer offered** in ca-central-1 (the oldest is 16.11). The live instances run 16.13 through `autoMinorVersionUpgrade`, so nothing is broken today, but **creating any new instance from this code fails**. That affects a new environment and the planned rebuild. Keep the pin on an offered version.
- **Prod is enrolled in RDS Extended Support** (`EngineLifecycleSupport: open-source-rds-extended-support`, the RDS default when it isn't set). Dev has it **disabled**, set outside CDK; drift detection doesn't flag it because the template doesn't set the property. PostgreSQL 16's standard support on RDS ends **2029-02-28**. After that, prod would pay Extended Support per vCPU-hour, roughly $150–160/mo for 2 vCPUs in years 1–2 and twice that in year 3. With it disabled, RDS upgrades the major version automatically at end of support instead. If that upgrade's pre-checks fail, it does charge. CDK 2.273 supports `engineLifecycleSupport` on `DatabaseInstance`. Standard support ends 2030-02-28 for 17 and 2031-02-28 for 18. RDS Proxy supports RDS for PostgreSQL 17; for RDS PG 18 it was unconfirmed (documented only for Aurora PG 18.3+).
- **The database is small, and most of the used disk is fixed overhead:** `FreeStorageSpace` shows ~5.9 GB used in prod and ~5.7 GB in dev, out of 100 GiB (~107.4 GB). **2.33 GB of it is WAL in both** (`TransactionLogsDiskUsage`). That comes from RDS defaults: `wal_keep_size` = 2 GB, and `archive_timeout` = 300 s forces a WAL file every 5 min even when idle. Log files are under 1 MB and there are no replication slots. The remaining ~3.3–3.5 GB is data, system databases and filesystem overhead. Prod is only ~0.2 GB larger than dev, so app data is likely a few hundred MB, not confirmed by SQL. October had no `ChargedBackupUsage`. The backup-storage CloudWatch metrics (`TotalBackupStorageBilled` etc.) are Aurora-only, so use Cost Explorer for backup charges.
- **RDS Proxy secret polling makes up about half of dev's CloudTrail events.** A 30-min sample had 343 of 718 events from it (`GetSecretValue` + KMS `Decrypt` by `rds.amazonaws.com`, about every 35 s per proxy). GuardDuty's CloudTrail analysis costs about the same in dev ($2.69) as prod ($2.56). Estimated full cost of the polling: ~$3/mo per account (Secrets Manager + GuardDuty + Security Lake), so a proxy costs about $27/mo rather than its $23.81 line.
- The prod maintenance window is `sat:09:38-sat:10:08` UTC. RDS assigned it, and it isn't set in CDK.

## 2026-11-19 — Decision: engineering choices for the cost plan

Details and alternatives are in `AWS_COST_OPTIMIZATION_PLAN.md`, sections 0 and 10.
- **The rebuild targets PostgreSQL 17**, with `engineLifecycleSupport` disabled. Standard support runs to Feb 2030, and RDS Proxy has supported RDS PG 17 since Nov 2024. PG 18 was set aside because RDS Proxy support for *RDS* PG 18 isn't documented (only Aurora 18.3+). Staying on 16 would have needed a separate upgrade before Feb 2029.
- **Self-managed NAT instance** in both accounts (`NatProvider.instanceV2`: `t4g.micro` prod, `t4g.nano` dev), replacing the NAT Gateway. Patching and minutes-long recovery are accepted. Removing the Secrets Manager and Bedrock interface endpoints follows.
- **Critical-tier alarms only**, in both accounts: all 43 warning-tier alarms are dropped. Problems are noticed only once they cross the critical threshold. The `SystemHealthCritical` composite must reference only critical alarms. **The dashboard is trimmed to ≤50 metrics** so it falls within CloudWatch's free tier.
- **Dev database stops outside working hours** (EventBridge Scheduler). A weekend test first checks whether RDS Proxy billing pauses while its target is stopped.
- **Dropped:** caching DB secrets in Lambdas ($0 saving; RDS Proxy makes 91–100% of the calls), and turning off API Gateway X-Ray (it would raise Security Hub APIGateway.3).

## 2026-11-19 — Decision: cost plan rollout is dev-first, and the dev hibernate switch is deferred

- **Dev first, then prod.** Every Phase 1 and Phase 2 change runs in dev first (Stage A). Prod follows only after a dev validation gate (Stage B): a full smoke suite, 5 working days without critical alarms, DLQ messages or Lambda errors, clean drift and diff, and the expected daily cost drops. Dev has no real load, so the gate is **functional only**. Performance is confirmed in prod against the guardrails, with in-place fallbacks (class change, Multi-AZ back on, NAT Gateway revert). Prod savings start a few weeks later as a result (Phase 1 is ~$128/mo); that's accepted. **Testing is manual**, using the plan's section 15 checklist: tester UI flows, each mapped to the Lambda and database user it exercises, plus engineer CLI checks. A full run happens before any change, so pre-existing dev failures aren't blamed on the plan. Dev has no other traffic, so the 5-day soak is bracketed by full runs. One thing testers must know: a chat answer that ignores the course material means retrieval failed silently.
- **The dev hibernate switch is deferred** to Phase 4 (Stage C), after both environments are stable. It's a `devPower=off|on` CDK flag that snapshots and removes dev's hourly resources (database, proxy, NAT, WAF, alarms) and restores them: ~$5/mo while off, an estimated ~25–40 min to turn on. **Full teardown was rejected as a switch:** the Amplify app ID is pinned in `constants/domains.ts` for the `ocelia-dev.arts.ubc.ca` redirect, the Cognito user pool is retained (redeploy means new users), and retained buckets and tables collide on redeploy. To keep the option cheap, P2.1 gives the new instance a fixed identifier and a standalone admin secret, and drops the `instanceResourceId` grants. Adding a fixed identifier later would force another instance replacement.

## 2026-11-19 — Decision: the idle Transit Gateway attachments stay

It's confirmed that the idle ca-west-1 Transit Gateway attachments can't be removed, in either prod (`arts-isit-prod-services`) or dev. They cost $44.64/mo each, and 0 bytes were carried. Track B items B1 and B3 in `AWS_COST_OPTIMIZATION_PLAN.md` are closed, and the plan's totals no longer assume removing them. That's ~$385/mo for both accounts after Phases 1–2, instead of ~$295. The attachments stay in the account baseline (~$104 prod, ~$68 dev); only the baseline split (B2) remains open. `AWS_BASELINE_COST_FINDINGS.md` now carries dated update notes; its original recommendation to delete the attachment is kept for the record.

## 2026-11-19 — Finding: Stage A prep (baselines, drift, API Gateway logging quirk)

- **Prod performance baselines** (30 days to 2026-11-19) are recorded in `AWS_COST_OPTIMIZATION_PLAN.md`, section 1. Chatbot p90 is 12.7 s, retrieval p90 2.05 s, and RDS ReadLatency 0 (all reads served from cache).
- **Dev matches the code:** `npm test` 42/42 suites (409 tests), and `cdk diff -c environment=dev` shows 0 differences across 7 stacks. For `cdk diff`, export SSO credentials (`aws configure export-credentials`) and unset `AWS_PROFILE`.
- **API Gateway stage quirk (prod and dev):** the template defines two `*/*` method settings: one from `deployOptions` (`metricsEnabled`, `loggingLevel: ERROR`) and one with the throttling limits. API Gateway merges them into a single entry, so throttling (100/s, burst 200) applies, but **execution-error logging and detailed metrics are off.** Drift detection reports this as drift on the stage. It's pre-existing and unrelated to the cost plan; fix it by merging the settings into one entry if the logs are wanted.
- **Alarm emails reach nobody, in prod or dev:** neither account's critical SNS topic has a subscription. The template's `EmailSubscription` ([observability-stack.ts:71]) was never confirmed, and SNS deleted it. Dev was re-subscribed with `aws sns subscribe` on 2026-11-19 and confirmed; prod hasn't been yet. The live subscription is created outside CloudFormation's view, so this needs re-checking whenever the topic is replaced.
- **The Amplify branch setup lives outside CDK:** dev's Amplify app has a hand-made `dev` branch (auto-build on), and the `ocelia-dev.arts.ubc.ca` domain association points at it. Prod builds `main`, and `ocelia.arts.ubc.ca` points at `main`. CDK defines only `addBranch("main")`, which in dev has auto-build turned off by hand. Neither the domain associations nor dev's `dev` branch are in CDK, and `AMPLIFY_DEFAULT_ORIGIN.dev` still names `main.<appId>`.
- **Other pre-existing dev drift:**
  - the dashboard tags are missing
  - Amplify `main` branch auto-build is off
  - the Amplify repository URL differs only in letter case, and the custom headers are a formatting false positive

## 2026-11-19 — Decision: include fixes F1–F3 in the cost plan rollout

These have no cost impact but were found during Stage A prep. All go dev first (`AWS_COST_OPTIMIZATION_PLAN.md`, section 5):
- **F1:** bring the hand-made Amplify setup into CDK (dev builds `dev`, prod builds `main`). Import dev's existing `dev` branch with `--import-existing-resources` if CloudFormation supports importing Amplify branches; otherwise leave it unmanaged. Never recreate it, because the custom domain is mapped to it. Also remove dev's unused `main` branch and point `AMPLIFY_DEFAULT_ORIGIN.dev` and the CORS list at `dev.<appId>`. The domain associations stay outside CDK.
- **F2:** restore the critical-topic email subscriptions. Dev was done 2026-11-19 (pending confirmation); prod is in Stage B.
- **F3:** merge the stage method settings into a single `/*/*` entry with throttling, `loggingLevel: ERROR` and an explicit `metricsEnabled: false` (detailed metrics have always been off and would add paid metrics). Create the execution log group in CDK with retention. Security Hub APIGateway.1 is FAILED on the stage in both accounts today.

## 2026-11-19 — Finding: orphaned S3 buckets in dev

Dev holds 24 orphaned `aila-apigatewaystack-*` buckets (8 sets each of chat logs, data ingestion and embeddings) and 6 `aila2-*` buckets. They're left behind by earlier deployments under `RemovalPolicy.RETAIN`. The current stack uses one of each (`describe-stack-resources` gives the physical names). Uploaded course documents end up in `aila-multimodalragstack-ir-bucket`, not the ingestion bucket, which is empty. The cost is negligible, but the leftovers may hold old chat logs and documents, so they're a data-retention question. Prod hasn't been checked. Not part of the cost plan.

## 2026-11-19 — Finding: retrieval tries to write to a cache it can only read

`ragRetrievalFunction` logs `EmbeddingCache put failed, continuing without cache store` (`AccessDeniedException` on `dynamodb:PutItem`) on every query, in prod (1,934 times in 30 days) and dev. The IAM is intentionally read-only for retrieval (`multimodal-rag-stack.ts`, "GetItem on EmbeddingCache table (read-only for retrieval)"), but `cache/embedding_cache.py` still calls `put`. It's harmless, because retrieval continues without caching, but it's noise in every log review. The fix is in the code (skip `put` in retrieval), not the IAM: query embeddings rarely repeat, so caching them would only grow the table. Not part of the cost plan.

## 2026-11-19 — Decision: drop P1.4 (budgets) and skip the step 0 baseline run

To simplify the rollout, the cost plan no longer creates its own AWS Budgets or Cost Anomaly Detection. Both accounts already have a $200/mo budget set up by others (prod's, "Arts ISIT Systems…", is permanently in alarm), and prod has someone else's per-service anomaly monitor. The `app` tag isn't an active cost allocation tag (linked accounts can't activate it), so a monitor limited to OCELIA's resources wasn't possible anyway. The step 0 full checklist run was also skipped, so the dev gate can no longer excuse a failure as "the same as before": every failure has to be fixed or explained.

## 2026-11-19 — Finding: Amplify branches can't be adopted with `--import-existing-resources`

`AWS::Amplify::Branch` supports CloudFormation import, but its only identifier is the read-only `Arn`. `--import-existing-resources` matches resources by name, so the change set shows the branch as **Add**, and deploying would fail because the branch already exists. What worked for dev's hand-made `dev` branch (Stage A step 1, F1):
1. Tag the live branch with the stack tags (`aws amplify tag-resource`), because an import doesn't apply tags.
2. Build an import template from the **deployed** template (`get-template --template-stage Original`) plus the synthesized branch resource, with `DeletionPolicy: Retain`.
3. `create-change-set --change-set-type IMPORT --resources-to-import` with `ResourceIdentifier: {Arn: ...}`, passing every stack parameter as `UsePreviousValue=true`. Check that it contains only the Import, then execute it.
4. Run the normal deploy for the remaining changes (here, deleting the unused `main` branch and changing the redirect source).

**Also found:**
- `cdk diff` (CLI 2.1145.0) rejects `--parameters`, so it can't build a change set for `AILA-AmplifyStack`, whose `githubRepoName` parameter has no default. It falls back to a template diff without saying why. Use `create-change-set` with `UsePreviousValue=true` to see the real change set, then delete it.
- **Branches are now `RemovalPolicy.RETAIN`.** The custom domains (outside CDK) are mapped to them, so taking a branch out of code must not delete it.
- **An API Gateway execution log group must use a literal stage name.** Referencing `deploymentStage.stageName` creates a cycle with the stage's dependency on the log group.
- **Change sets list a `SpecRestApi` with an `AWS::Include` body as modified** whenever the stack has other changes, even when the include location is unchanged.

## 2026-11-20 — Finding: Security Hub score in dev (86.8%) is mostly not OCELIA's to fix

Dev runs only AWS Foundational Security Best Practices, managed from a UBC delegated-admin account. Findings are aggregated from six regions (ca-central-1, ca-west-1, us-east-1/2, us-west-1/2). The score is per control: 322 of 371 pass and 49 fail. A control fails if any of its resources fails, in any region.
- **16 controls fail only on UBC-owned resources:** account settings such as Config.1, GuardDuty.1 (other regions), Inspector.1–4, Macie.1, SSM.6/7, IAM.7, S3.1, EC2.172 and EC2.182; the Control Tower VPC's default SG and NACL (EC2.2, EC2.21); and the CrowdStrike secret (SecretsManager.3). **EC2.172 (VPC Block Public Access) must never be enabled in these accounts:** it blocks internet-gateway traffic, which would cut NAT egress for chat and ingestion.
- **14 controls are mixed,** so OCELIA alone can't make them pass: CloudFormation.3/4 (104 UBC StackSet stacks), EC2.10/55–58/60 (VPC interface endpoints; adding them for OCELIA would contradict P2.3), EC2.15, S3.5/S3.9/S3.13, SecretsManager.1/4.
- **17 controls fail only on OCELIA's current resources,** and **2 on a stopped SageMaker notebook** (`view-data-notebook`, in AILA's isolated subnet, created 2025-11-03, owner unknown).
- **The cleanup backlog affects the score:** the 27 orphaned `aila-`/`aila2-` buckets are the only OCELIA buckets failing S3.5 (TLS-only); the current buckets pass. `undefined-VpcStack` is a ROLLBACK_COMPLETE shell from 2026-06-30.
- **The identity pool's `allowUnauthenticatedIdentities: true` is unused.** The frontend sets `allowGuestAccess: false`, and the unauthenticated role has no permissions, so Cognito.2 can be fixed for free.
- **APIGateway.1 passes since fix F3.**
- **Ceiling without UBC:** about 92%.

## 2026-11-20 — Cleanup: dev leftovers from the Security Hub review

- **Deleted:** `undefined-VpcStack` (a ROLLBACK_COMPLETE shell from 2026-06-30; all its resources were already gone) and the **24 empty orphaned `aila-`/`aila2-` buckets**. Before deleting, each was confirmed to have zero objects, versions and multipart uploads, and no live Lambda environment, SSM parameter or AILA stack template referenced any of them.
- **Then deleted by decision (data minimisation; nothing used them):** three orphaned buckets that held data. One held chat-log CSV exports keyed by instructor email (Apr–Jun 2025, likely student conversations), one 52 course documents (75 MB, Jun 2025), and one a single `test.pdf`.
- **Not OCELIA's:** the two `cf-templates-1amajmft876tv-*` buckets hold UBC Hybrid Cloud's `VPC-TGW-v1-CA-West.yaml` (2025-01-22, the Transit Gateway setup). They still fail S3.5, S3.9 and S3.13, so those controls can't pass from OCELIA cleanup alone.
- **Deleted by decision, together with its execution role and customer-managed policy: SageMaker `view-data-notebook`** (owner unknown; the role was last used 2026-04-29): it was stopped, had a 5 GB volume, and was attached to the **database security group** in AILA's isolated subnet, with direct internet access and root access on. Its execution role (`AmazonSageMaker-ExecutionRole-20250328T133832`) had `AmazonSageMakerFullAccess`. It looked like an ad-hoc database browsing tool; data_export.md's SSM tunnel is the supported route.

## 2026-11-20 — Decision: Security Hub fixes that add no running cost

Rule from the team: fix only what doesn't raise the monthly bill. Done in code (dev first; prod follows with Stage B):
- **Cognito.2:** the identity pool no longer allows guest identities, and the unused unauthenticated role was removed. The SPA already sets `allowGuestAccess: false`.
- **Cognito.6 and DynamoDB.6:** deletion protection on the user pool and all 4 DynamoDB tables.
- **AppSync.2:** the Event API logs resolver errors only (`excludeVerboseContent`). It's set on the L1 `CfnGraphQLApi`, because the L2 `logConfig` always adds a `Custom::LogRetention` Lambda (never-expire by default). An explicit log group carries the retention.
- **RDS.9 and RDS.36:** `postgresql` and `upgrade` logs are exported. `cloudwatchLogsRetention` was already set but applied to nothing. Retention uses CDK's `Custom::LogRetention` in DatabaseStack, because an explicit log group would race RDS, which creates the group when exports are enabled. Measured volume is about 100 KB a day in dev.
- **RDS.11 and RDS.8:** 7-day backups and deletion protection in both environments. Backup storage is free up to the allocated storage. **The P2.1 rebuild must now turn off deletion protection in dev too**, as in prod.
- **RDS.10:** dev's drifted `EnableIAMDatabaseAuthentication` was set back to true with the CLI, an online change. The template already said true.
- **CloudFormation.3 hygiene:** termination protection on all 7 stacks. The control still fails because of UBC's StackSets.

**Not done, and why:**
- **DynamoDB.2 (point-in-time recovery):** the only fix with a measurable cost (~$0.03/mo in dev).
- **Cognito.1/.4 (Plus tier, about $0.02 per MAU), Cognito.5 (MFA) and RDS.6 (dev Enhanced Monitoring):** cost or user-experience trade-offs; open for the team.
- **RDS.5, RDS.23, KMS.2:** accepted risks. Suppressing them needs UBC security's agreement. Per the Security Hub docs, a control whose findings are all suppressed shows **No data**, not Passed.
- **EC2.10/55–58/60:** would need about $96/mo of interface endpoints, the opposite of P2.3.
- **EC2.15:** deferred to P2.2 (NAT instance public IP).
- **SecretsManager.1/.4:** rotation is a separate project.
- **16 UBC-only controls:** listed in the 2026-11-20 finding. **Never enable EC2.172 in OCELIA's accounts.**

**Deployed to dev 2026-11-20 and verified live:**
- the database is the same instance; backups 7 days, deletion protection on, IAM authentication on, `postgresql`/`upgrade` exports with 14-day log groups
- the user pool's deletion protection is ACTIVE and the identity pool allows no guests
- all 4 tables have deletion protection
- AppSync logs at ERROR with verbose content excluded, into a log group with 30-day retention
- all 7 stacks have termination protection
- health after the deploy: the site returns 200, `orphanCleanupFunc` (master user, via the shared proxy) returns 200, and no Lambda errors

**Found while checking:** `AILA-dev-ApiGateway-MissingTraffic` (Count, 15 × 60 s, missing data treated as breaching) pages the **Critical** topic whenever dev's API is idle for 15 minutes. Now that F2 restored the email subscription, idle dev sends alert emails. Handle in Stage A step 3 (P1.3): drop the alarm in dev, or stop it paging.

## 2026-11-24 — Finding: large-image PDFs OOM the ingestion Lambda and stay at "Reading document"

**Symptom (prod):** A 140.8 MB, 30-page PDF stays at "Reading document" (`ingesting`) and the wizard shows "Timed out". The same file has failed 6 times: 5 uploads on 2026-11-20 and 1 on 2026-11-24. This is not the idle-Inactive problem from 2026-10-26: each attempt is warm and gets through extraction.

**Root cause (CloudWatch logs):** Every attempt ends with `Runtime.OutOfMemory` at 1024 MB (`ragIngestionFunction`), about 3 s after "Images uploaded to S3", inside `IRPersistence.persist`. The PDF has only 7 images, but they extract to about 125 MB of PNG (largest 46.6 MB). At persist time the process holds the PDF bytes (141 MB), the image bytes (125 MB), their base64 strings in the serialized dict (~167 MB), the `json.dumps` string (~167 MB) and its `.encode()` copy (~167 MB), plus the runtime. Lambda's 2 async retries repeat the same OOM, so each upload costs 3 attempts of about 41 s.

**Why the UI never shows "failed":** An OOM kills the process, so none of the handler's `except` blocks run. `processing_status` stays `ingesting`. The function has no EventInvokeConfig or on-failure destination, so the event is dropped silently after the retries.

**Why nobody was told:** The ingestion ErrorRate alarms did go to ALARM (2026-11-19, 11-20, 11-24), but RAG alarms publish to `AILA-prod-Warning`, which has no subscribers. The F2 fix covers the Critical topic only, so it would not have caught this either.

**Second, hidden limit:** Bedrock rejects any image whose base64 is over 5 MB (seen in prod enrichment logs: `image exceeds 5 MB maximum: 8007176 bytes > 5242880 bytes`). `vision_service.py` sends images without resizing. Even with more ingestion memory, 5 of this PDF's 7 images could not be described.

**Side effect:** Each failed upload leaves the source PDF and its extracted images in the IR bucket, and a `processing_status` row stuck at `ingesting`.

## 2026-11-25 — Decision: fit images to the vision limits, 2048 MB ingestion, mark crashed ingestions 'failed'

Fixes the finding above. Implemented on `dev`.

**1. Images are downscaled during ingestion** (`ingestion/image_fit.py`). Every image is capped at 1568 px on the long edge and 3,932,160 bytes, which is Bedrock's 5 MB base64 limit. 1568 px is the most Haiku 4.5 and Sonnet 4.5 read; larger images are downscaled by the model anyway. Re-encoded images are PNG, because image escalation derives the media type from the `.png` S3 key. The PDF adapter fits each image as it is extracted, so full-resolution PNGs never pile up, and it caps the page-render zoom. `IRBuilder` applies the same fit to every adapter's images (PPTX, DOCX, HTML, plain images); for an image that already fits, this is a header read. `width`/`height` metadata keep the source size, which the small-image filter uses, and `stored_width`/`stored_height` are added when an image is downscaled. An image Pillow can't decode is kept as extracted, as before. The PDF adapter then tries PyMuPDF instead.
- Measured locally on a synthetic 120 MB PDF with 7 large photos: peak memory went from 1,816 MB to 587 MB, stored image bytes from 359 MB to 25 MB, the IR document from 479 MB to 34 MB, and extraction from 8.7 s to 2.4 s.
- Students see these images through the figure view, so 1568 px is also the display resolution. Raise `MAX_LONG_EDGE_PX` (to 2576 px) together with a move to a high-resolution vision model. Stored images only change when a file is re-ingested.

**2. Ingestion memory is 2048 MB, up from 1024.** This is headroom for 200 MB uploads and image decoding. CPU scales with memory, so runs are shorter, and the cost per upload is roughly unchanged.

**3. Files whose ingestion fails are marked `failed`:**
- When the handler catches an error itself (unsupported format, size limit, extraction failure, unexpected error), it writes `processing_status='failed'`. Those paths return normally, so Lambda never retries them.
- For crashes the handler can't catch (out of memory, timeout), there is an async on-failure destination. After 1 attempt plus 2 retries, Lambda sends the invocation record to `ragIngestionFailureFunction`, which marks the file `failed`. That function uses the same image with its own command (`ingestion.failure_handler.handler`), 256 MB, and its own least-privilege role. Like the other container functions, it has a daily warm-up and Tier 2 alarms.
- The wizard already treats `failed` as final ("Processing failed"), so no frontend change was needed. `parse_s3_key` moved to `ingestion/s3_key.py` so the failure function doesn't load the document adapters.

**Alternatives considered:**
- *Memory increase only:* not enough. The synthetic file peaked at 1.8 GB, and oversized images would still fail in vision enrichment.
- *Downscaling only in enrichment:* the OOM happens in ingestion, before enrichment runs.
- *Making the ingestion function its own failure destination:* risks a failure loop, and it's an unusual pattern.
- *An SQS queue as the destination, consumed by enrichment:* mixes two responsibilities in one function.
- *Treating a long-running `ingesting` as failed in the UI:* leaves the database wrong.

**Not addressed:** images stored before this change still exceed the limits; re-ingesting a file fixes its images. Also, PPTX and DOCX images that are JPEG are stored under `.png` keys, so image escalation labels them `image/png`. That is a pre-existing mismatch and is unchanged for images within the limits.

**Deployed to dev 2026-11-25** (`AILA-MultimodalRagStack` and `AILA-ObservabilityStack`, with `--exclusively`). Beforehand, `cdk diff` showed no differences in the other 5 stacks. After the deploy:
- Ingestion is at 2048 MB, and its EventInvokeConfig has 2 retries with an on-failure destination of `ragIngestionFailureFunction`.
- The failure function's two alarms are OK.
- Warm-up invocations of ingestion, the failure function, enrichment and retrieval all returned `{"warmup": true}` on the new image.
- A synthetic failure record for the nil UUID reached the database through the VPC and proxy, and the update matched no rows.
- **End to end in dev (2026-11-25, the same 140.8 MB PDF that failed in prod):**
  - The source images turned out to be lossless PNGs, 3–33 MP each. 5 of the 7 were downscaled to 1.95–2.99 MB; the other 2 were already within the limits.
  - Ingestion succeeded on the first attempt in 29.2 s, with a peak of 781 MB at 2048 MB. In prod, all 3 attempts ran out of memory at 1024 MB.
  - The IR document was 17.3 MB.
  - Enrichment described all 7 images with no vision errors and stored 166 retrieval units. Status reached `complete` about 73 s after the upload landed in S3.

**Deploy note:** the CDK CLI can't use the `vincent.adm-dev2` profile directly ("Unable to resolve AWS account"). Its SSO session name, `'create new profile'`, contains spaces; the AWS CLI accepts that, but the SDK the CDK uses does not. Workaround: `eval "$(aws configure export-credentials --profile vincent.adm-dev2 --format env)"`, unset `AWS_PROFILE`, then run `cdk`.

## 2026-11-26 — Decision: a per-environment sizing profile drives the cost-plan rollout

`cdk/lib/constants/sizing.ts` holds each environment's sizes and one flag per cost-plan step: `legacyProxies` (P1.1), `warningAlarms` and `freeTierDashboard` (P1.3), `database.rebuild` (P2.1: `none` → `created` → `cutover` → `done`, one deploy each), `nat` (P2.2) and `interfaceEndpoints` (P2.3). Stage A moves dev's flags; prod's stay at today's values, so the `dev` branch can go to prod at any time (for example, the ingestion fix) without taking prod through a step early. Stage B flips prod's flags in the plan's order. After each change, prod's synthesized templates were compared with a baseline: they're unchanged apart from `CDKMetadata`.

**Why flags rather than sequential commits:** P1.1 and P2.1 are multi-deploy sequences, and prod has to replay them. With flags, every intermediate state is still in the code, and tests cover each stage (`database-rebuild.test.ts`, `critical-only-alarms.test.ts`, `nat-and-endpoints.test.ts`, `shared-proxy.test.ts`).

## 2026-11-26 — Finding: Stage A steps 2–4 in dev (P1.1, P1.3, P2.1)

Run from the CLI on 2026-11-25/26, with engineer checks substituted for the manual checklist (to be run before the dev gate).
- **P1.1 deploy 2:** before removing the 3 per-user proxies, their `ClientConnections` had been 0 since the 19 Nov cutover and nothing imported their exports. Afterwards, each database user made a real call through the shared proxy: master (`orphanCleanupFunc`), table creator (admin `GET /admin/courses`), app user (ingestion failure handler).
- **P1.3:** 32 warning alarms removed (67 → 35 metric alarms, plus 2 composites). **The `DataPipelineHealth` composite reads `SQS-QueueDepth-Warning` and `SQS-QueueAge-Warning`**, so those two stay despite the name. The dashboard now graphs 30 metrics (Tier 1 functions plus an account-wide Lambda error total), and synth fails above 50. It isn't confirmed whether alarm-status widgets count toward the free tier's 50 metrics; check the dashboard usage type in Cost Explorer.
- **`AILA-dev-ApiGateway-MissingTraffic` doesn't page in dev:** its actions are disabled (`actionsEnabled: isProd`). The 2026-11-20 entry overstated this.
- **P2.1 rebuild** (`aila-databasestack-postgres`, fixed identifier, standalone admin secret `…/rdsDbCredential-v2`, its own security group shared with the proxy):
  - `EngineVersion: '17'` (major only) got **17.9**, RDS's default minor, not the newest (17.12). Auto minor upgrades move it forward, and a retired minor can't break a new instance the way the `VER_16_10` pin did.
  - **Dev had 47 leftover login roles** from before ADR-017. Only the two in the current secrets were copied, with `readwrite` and `tablecreator`. Before the copy, a check confirmed no object granted to anyone but the master user and those two group roles. All tables are owned by the master user.
  - The copy took **57 s** for 268 MB: dump 27 s (115 MB), a single-transaction `pg_restore --exit-on-error` 29 s with no errors, then `ANALYZE`. All 13 tables matched on row count, and all 24 indexes were valid. pgvector went from 0.8.0 to 0.8.1. The only privilege difference is PostgreSQL 17's new `MAINTAIN` privilege on the owner's ACL.
  - **pgbench** (retrieval's real vector search, module-scoped, 60 s, p95): original `t3.micro` PG16 25.6 ms at 3 clients and 305 ms at 30; `t4g.small` PG17 17.2 and 187 ms; `t4g.micro` PG17 17.1 and 203 ms. No failures, and the cache hit rate was 100%.
  - The cutover deployed 5 stacks in ~6 min. The proxy's target, admin secret and security group all changed in place. The initializer re-ran cleanly against the restored data (it reuses the stored credentials, ADR-017). Retrieval returned course material.
  - The unused `rds-db:connect` grants (6 in MultimodalRagStack, 1 in the proxy role) were dropped at the cutover. No code generates IAM auth tokens.
  - Deploy C deleted the original instance, with its final snapshot kept. Before Deploy C, deletion protection was turned off with the CLI.
- **The bastion role can't read secrets** (`AILA-BastionSSMRole` has only `AmazonSSMManagedInstanceCore`). The copy ran on the bastion with a temporary inline policy, `TempP21DatabaseCopy`, which was removed afterwards. For prod, add the same temporary policy, or run the copy from a VPC CloudShell environment.
- **Retrieval leaves its connections `idle in transaction`** after a query (psycopg2 doesn't autocommit). This is pre-existing. It can pin proxy connections under load; follow up with the scaling work.
- **A CLI deploy can report failure when only the local network dropped** (`getaddrinfo ENOTFOUND` while monitoring). CloudFormation finishes anyway. Check `describe-stacks` before retrying.

## 2026-11-26 — Finding: UBC's SCP blocks every route change, so P2.2 (NAT instance) can't be done by OCELIA

The dev deploy of P2.2 failed on the two private subnets' `DefaultRoute` updates: `ec2:ReplaceRoute` was explicitly denied by an organization SCP (`p-46peec1v`) for CloudFormation's execution role. EC2 `--dry-run` with the admin SSO role shows the SCP also denies `CreateRoute`, `DeleteRoute` and `CreateRouteTable`. Deleting VPC endpoints is allowed. The VPC's routes were created in 2025, so the SCP came later. Prod hasn't been checked, but it's in the same organization.

**Recovery that worked:** the rollback needed `ReplaceRoute` too and left `AILA-VpcStack` in `UPDATE_ROLLBACK_FAILED`. The live routes had never changed, so `continue-update-rollback --resources-to-skip <both DefaultRoute logical IDs>` was safe. The stack reached `UPDATE_ROLLBACK_COMPLETE` and deleted the NAT instance. Egress was never interrupted.

**Effects:**
- **P2.2 is blocked in both environments** until UBC Hybrid Cloud allows the route change or makes it. The NAT instance code stays behind `sizing.nat`. Its AMI is pinned in `NAT_INSTANCE_AMI`, because `cdk.context.json` is git-ignored and a lookup pin wouldn't travel. The default user data uses `ip route`, not net-tools.
- **Phase 4's hibernate switch** assumed removing and restoring NAT. Recreating a NAT Gateway changes the route target, which the SCP also blocks.
- **P2.3 goes ahead without P2.2.** It removes the Secrets Manager and Bedrock interface endpoints, and those calls use the managed NAT Gateway (data processing is cents). The plan sequenced P2.3 after P2.2 only because a NAT instance would be less reliable.
- **P2.3 deployed to dev on 2026-11-26.** Both interface endpoints are gone. From a private subnet, Secrets Manager and Bedrock Runtime resolve to public addresses and answer through the NAT Gateway, and retrieval returns course material. `cdk diff` shows 0 differences across dev's 6 stacks, and there were 0 Lambda errors.

## 2026-11-26 — Decision: CloudWatch Logs IAM grants use log group ARNs (AWS change enforced 2027-04-26)

**Context:** AWS emailed the dev account (724772090264): *"[Action required] Update CloudWatch Logs IAM policies by April 26, 2027 to avoid losing access."* From that date, log-group actions (`CreateLogGroup`, `DescribeLogStreams`, `PutRetentionPolicy`, …) need a log group ARN (`arn:aws:logs:<r>:<a>:log-group:<name>`). A log-stream ARN (`log-group:<name>:*` or `…:log-stream:…`) stops granting them. Only `PutLogEvents`, `GetLogEvents`, `CreateLogStream` and `DeleteLogStream` stay stream-scoped. AWS states the rollout is region by region. The AWS notice isn't public; its text is quoted in [aws-solutions-constructs#1494](https://github.com/awslabs/aws-solutions-constructs/issues/1494).

**Finding (dev, read-only scan of all 112 roles):** 17 affected statements, all OCELIA's. Nothing from the org StackSets (Control Tower, CrowdStrike, Cloudability, …) is affected. AWS-managed policies (`AWSLambdaBasicExecutionRole` etc.) use `Resource: "*"` and are unaffected.
- 15 Lambda roles granted `logs:CreateLogGroup` on `log-group:/aws/lambda/<fn>:*`. Unused: CDK creates every one of these groups (`makeLogGroup`), so Lambda never calls it.
- The DBFlow initializer role, same pattern. This is the only function whose group Lambda created itself (Feb 2025, no retention), so the permission matters on a brand-new environment.
- The CDK-generated VPC flow log role grants `logs:DescribeLogStreams` on the group's `Arn` attribute (`…:*`). AWS documents that permission as required for flow logs. `aws-cdk-lib` main still does this (checked 2026-11-26), so upgrading won't fix it.

**Decision:**
- Lambda roles with a CDK-managed group: drop `logs:CreateLogGroup`. This also stops Lambda from recreating a deleted group with no retention.
- DBFlow initializer: `logs:CreateLogGroup` moves to its own statement on the bare group ARN. Making the group CDK-managed was rejected because it would collide with the existing group (verified in dev; prod ran the same initializer, so presumably the same).
- VPC flow logs: `VpcStack.grantFlowLogDescribeLogStreams` adds `logs:DescribeLogStreams` on the bare group ARN (both VPC branches). Remove it once `aws-cdk-lib` grants it correctly. CDK's original `…:*` statement stays, so a per-statement scan, possibly including AWS's, may still list that role even though access is preserved.
- Guardrail test in `cdk/test/iam-policies.test.ts`: each log-group action granted on a log-stream ARN must also be granted on a group ARN or `*` in the same policy. Covers the API Gateway, Database, DBFlow, RAG and VPC stacks.

**Status:** `cdk diff` in dev showed only these 17 IAM changes (4 stacks). **Deployed to dev 2026-11-26** (VpcStack, MultimodalRagStack, ApiGatewayStack, DBFlowStack, `--exclusively`). Afterwards: all 4 stacks `UPDATE_COMPLETE`; `cdk diff` shows 0 differences across 7 stacks; the live scan (per role) finds 0 affected; the VPC flow log reports `DeliverLogsStatus: SUCCESS`, and new flow-log events arrived after the update. The DBFlow initializer trigger didn't re-run. Not yet deployed to prod (a separate account). Prod is tracked as **F4** in `AWS_COST_OPTIMIZATION_PLAN.md`: it ships with Stage B step 1 and is verified with E13. The scan is `scripts/check_cloudwatch_logs_iam.py` (read-only, AWS CLI only).

## 2026-12-15 — Finding: first Stage B deploy to prod (`dev` at `ebe957d`)

`main` was fast-forwarded to `dev` (`ebe957d`) and deployed with `npm run deploy:prod`. Prod's sizing flags were unchanged, so this shipped everything not behind a flag:
- the ingestion fix (2026-11-25): image fitting, 2048 MB, `ragIngestionFailureFunction` as the on-failure destination
- F1 (prod gains only `Retain` on its `main` branch), F3 and F4
- the Security Hub fixes (2026-11-20)
- **P1.1 deploy 1.** The shared proxy isn't behind a flag, so every prod database client now uses it. The 3 old proxies and their exports stay while `legacyProxies` is `true`.

Prod is still Multi-AZ: P1.2 isn't in code yet (`multiAz: isProduction` in `database-stack.ts`).

**Before the deploy:**
- No stack lost an export that another stack imports, so no `--exclusively` step was needed (unlike 2026-10-27).
- Neither log group the release creates by name (`API-Gateway-Execution-Logs_<apiId>/prod`, `/aws/appsync/apis/<apiId>`) existed beforehand.
- E13 baseline: 16 affected statements, all OCELIA's (14 Lambda roles, the DBFlow initializer, the VPC flow log role). Dev had 17. All 16 are what the 27 Oct code produces.
- `cdk diff`: the only destroy was the unauthenticated role. The DB instance changed only `EnableCloudwatchLogsExports`, the legacy proxies were untouched, and the DB initializer's trigger didn't change, so it didn't re-run.

**Verified after the deploy:**
- `cdk diff` shows 0 differences across 7 stacks.
- The shared proxy's target is `AVAILABLE`.
- The stage has one `*/*` setting (ERROR, throttling 100/200, `metricsEnabled: false`).
- Ingestion runs at 2048 MB with the failure function as its on-failure destination.
- E13 finds 0 affected roles (118 scanned), and both flow logs report `SUCCESS`.
- F2: the `AILA-prod-Critical` email subscription is confirmed (E12).
- `postdeploy:prod`'s ECR garbage collection deleted 5 old image assets (2.5 GiB).

**Still open:**
- the quick checklist after the deploy, and E1
- P1.1 deploy 2 (once the old proxies' `ClientConnections` stay at 0), P1.3, and P1.2's code change

**Findings for future deploys:**
- **Lambda asset hashes include git-ignored `__pycache__` folders** (for example `lambda/initializer`, `lambda/deleteModule`). Synthesizing from a clean tree (`git archive`, a fresh clone, CI) changes those functions' code hashes. For the initializer, that re-runs the DB initializer trigger. The initializer is idempotent (ADR-017), but expect the re-run when deploying from a clean tree.
- `cdk diff` in change-set mode shows `{{changeSet:KNOWN_AFTER_APPLY}}` for Role, VpcConfig, LoggingConfig and Layers on every modified Lambda, and a bare `[~]` on the user pool's `LambdaConfig` and the identity pool's providers. These are references CloudFormation can't resolve yet, not changes. Check instead that the referenced resources aren't changed themselves.
- ObservabilityStack's diff always reports "Omitted 1 changes because they are likely mangled non-ASCII characters", even at 0 differences. It's harmless.
- Replacement check over a saved diff: `grep -n -E " (destroy|replace|may be replaced|orphan)$"`.

## 2026-12-15 — Finding: a 939-page PDF times out ingestion at 300 s, and enrichment would exceed 900 s next

**Symptom (prod, 21:00 UTC, right after the 2026-12-15 deploy):** a 56 MB, 939-page PDF stays at "Reading document", and the wizard shows "Timed out". The PDF holds 710 images, 11,480 text blocks, 61 tables and 39 formulas. This is not the 2026-11-24 out-of-memory crash: memory peaked at 520 of 2048 MB, and image fitting worked (18 images downscaled, all within the limits).

**Root cause:** `ragIngestionFunction` has a 300 s timeout.
- PDF extraction alone took 285.5 s, about 0.3 s per page. Building the IR took 1.2 s.
- The function was killed 12 s into the image upload and IR persist (`Status: timeout`).
- Images weren't the slow part. The cost is per page (text blocks, `find_tables`, `get_drawings`, page renders), and it adds up over 939 pages. The split between those steps wasn't profiled.

**Why the wizard says "Timed out" while the status stays `ingesting`:**
- The wizard stops polling after 300 s (`POLLING_TIMEOUT_SECONDS`).
- A timeout kills the process, so the handler can't mark the file failed.
- Lambda retries the async event twice (21:06, then about 21:13). Both retries hit the same timeout, because it's deterministic for the same file.
- Only then does the event go to `ragIngestionFailureFunction`, about 18 min after the upload.

**The next limits for a document this size:**
- **Enrichment embeds one unit at a time** with Titan v2. Prod logs (Nov–Dec) show 80–115 ms per uncached unit. About 12,300 units would take 16–24 min, over the function's 900 s timeout. Embeddings are cached per unit, so SQS retries would make progress, but the first attempt would fail.
- **`VISUAL_CAP` is 30 vision calls per document**, so 680 of the 710 images would get fallback descriptions.
- **The IR embeds every image as base64 in one JSON.** Persisting it holds about 5 copies of the image bytes, and enrichment loads the whole document. That's estimated to fit for this file, but it grows with the image count.

**What happened to this upload:**
- All 3 attempts timed out (21:05, 21:11, 21:18).
- The failure function ran 2 s after the third timeout (`condition: RetriesExhausted`): the first real use of the failure path in prod. Its update matched no rows, because the wizard had stopped polling at 21:15:10, still at `ingesting`. Closing the wizard discards the draft module and its files (`cleanup_module`).
- The source PDF stayed in the IR bucket.
- **Lesson for testing large files: keep the wizard open until the file finishes.**

## 2026-12-15 — Decision: let large documents finish (900 s ingestion, no ingestion retries, parallel embeddings, wizard wording)

Fixes the finding above. Implemented on `dev`.

- **Ingestion timeout 300 → 900 s**, Lambda's maximum. At about 0.3 s per page, the 939-page PDF needs about 285 s to extract. Billing follows actual duration.
- **Ingestion async retries 2 → 0.**
  - The handler catches its own errors and marks the file `failed`. Only uncatchable crashes (timeout, out of memory) reach Lambda's retry, and those repeat for the same file.
  - With a 900 s timeout, two retries would mean about 48 min before a file shows `failed`; now it's one attempt.
  - Throttles and Lambda service errors are still retried by the async queue.
  - **Trade-off:** a one-off transient crash now fails the file, and the instructor uploads it again.
- **Parallel embeddings in enrichment: `EMBED_CONCURRENCY=4`**, set in CDK.
  - **Sizing, from prod metrics:** about 60 tokens per Titan v2 call and about 10 calls/s per worker. 4 workers use about 145k of the account's **300k tokens/min** Titan v2 quota; requests (6,000/min) aren't the limit.
  - **Headroom:** the rest is left for chat retrieval, which embeds every student question and silently answers without course material when it's throttled. There were 0 Titan throttles in 60 days before this change.
  - **Expected:** about 12,300 units in about 5–7 min instead of 16–24.
  - **`EmbeddingCache` is now thread-safe.** boto3 resources can't be shared between threads, so the constructing thread keeps its table and other threads build their own from a new boto3 session. Retrieval, single-threaded, behaves as before.
  - **X-Ray needed no change.** Retrieval already makes boto3 and database calls in threads under `patch_all()`, with 0 missing-segment errors in prod (7 days).
- **Wizard wording.**
  - A file is labelled `timed_out` after 30 min instead of 5, and the label is "Still processing…" (blinking, styled as in progress) instead of "Timed out".
  - Polling already continued after `timed_out`, and the label switches to Complete or Processing failed when the backend finishes.
  - Not "check back later": leaving the wizard discards the draft and its files.
  - **Side effect:** automatic topic suggestions (`shouldAutoGenerate`) now wait for a slow file instead of running without it after 5 min.
- The ingestion entry in `lambdaFunctionInfos` now reads the function's timeout. It was a stale `300`, but it only feeds the Tier 1 duration alarm, which ingestion doesn't have, so no alarm changes.

**Alternatives considered:**
- **Faster PDF extraction** (profiling `find_tables` and `get_drawings`): not needed within 900 s; deferred.
- **More embedding workers (8+):** would use nearly all of the token quota and throttle chat.
- **Bedrock batch inference:** asynchronous (minutes to hours), a poor fit for an upload wizard.
- **A page cap:** decide after testing the same PDF in dev.

**Verification (local):**
- Tests: CDK 50 suites / 480 tests, frontend 115 files / 661 tests, Python 1065 tests (Python 3.12, image requirements).
- Offline dev synth against `HEAD`: only MultimodalRagStack changes (ingestion `Timeout` and `MaximumRetryAttempts`, `EMBED_CONCURRENCY`, and a new image for ingestion, its failure function, enrichment and retrieval). The prod synth shows the same; no alarm changes.

**Still open:**
- **Enrichment crashes** (timeout, out of memory) aren't caught. After 3 SQS receives the message goes to the dead-letter queue, and the file stays `enriching`. Ingestion has an on-failure path; enrichment doesn't.
- **The IR's base64 images**, and `VISUAL_CAP` (30 vision calls per document), as described in the finding.

## 2026-12-15 — Decision: enrichment failure path, IR images by reference, vision cap 300, PDF page limit 1,000

Closes the items left open by the previous entry. Implemented on `dev`. The page limit (1,000) and the vision cap (300) are the team's "for now" values: revisit them after the large-PDF test in dev.

- **Enrichment failure path.**
  - `ragIngestionFailureFunction` also empties the enrichment dead-letter queue (SQS trigger, batch 10). Each message marks its file `failed`, unless the file is already `complete`: a crash right after enrichment's final write can still exhaust the retries.
  - The function keeps its name, because renaming would replace it and its alarms.
  - The DLQ's visibility timeout is now 180 s (6× the consumer's 30 s, as AWS recommends).
  - **Alarm:** the DLQ's depth now drops to 0 within seconds, so its critical alarm counts `NumberOfMessagesReceived` instead. The email, the Critical topic and the alarm count are unchanged.
  - **Trade-off:** failed messages are no longer kept for replay; the instructor uploads the file again.
  - **Alternative considered:** forwarding failed messages to a holding queue, to keep replay. It means one more queue and its IAM permissions.
- **IR images by reference.**
  - Ingestion already uploads each image to `images/{course}/{module}/{element_id}.png`. It now releases the bytes once the upload succeeds.
  - The IR stores the `image_s3_key` with empty content (`content_in_s3: true`).
  - `VisionService` downloads an image only when it describes it. Its S3 client is created once, under a lock, because vision calls run in parallel.
  - An image whose upload failed stays base64-encoded. Older IRs still load, so there's no IR version bump.
  - Enrichment's role already had `s3:GetObject` on the bucket.
  - **During a deploy:** for a few seconds, an old enrichment function may read a new-format IR. Its images would then get the fallback description.
- **Vision coverage: up to 300 calls per document** (was 30).
  - **Spread across the document:** when there are more images than the cap, the ones described are spread evenly across the document, not the first N. That way every chapter of a textbook gets some.
  - **Parallel and time-limited:** 6 run at a time, and none starts after 300 s, which keeps enrichment inside its 900 s timeout. Results stay in document order.
  - **Inputs, from prod:** the median vision call takes 1.85 s (40 enrichments over 60 days). The Haiku 4.5 cross-region quota is 10,000 requests and 5M tokens per minute, shared with chat.
  - **Cost:** estimated at about $0.0035 per image, so at most about $1.05 per document.
  - **Settings, from CDK:** `VISION_CAP`, `VISION_CONCURRENCY` and `VISION_TIME_BUDGET_SECONDS`.
- **PDF page limit: 1,000.** `MAX_PDF_PAGES` (from CDK; 0 disables it) is checked right after the PDF opens, before extraction, so a larger PDF is reported failed within seconds. Capacity is set by enrichment, estimated at about 1,000–1,400 pages within its 900 s; ingestion could take about 2,500.
- **Failure reasons in the wizard.**
  - `mark_failed` stores a short, instructor-facing reason in `Module_Files.metadata.processing_error`. No schema change; other metadata keys are kept.
  - The status API returns the reason only for files that are `failed`, and the wizard shows it under "Processing failed".
  - Reasons cover: unsupported type, size limit, page limit, unreadable file, unexpected error, timeout, out of memory, other crash, and enrichment giving up.
- **Deploy note:** `cdk/lambda/lib` is one shared zip for 7 ApiGatewayStack functions. Changing `instructorFunction.js` redeploys all 7 with the same code.

**Verification (local):**
- **Tests:**
  - Python 1,100: Python 3.12 with the image's requirements; includes a real PyMuPDF page-limit test and a test that parallel vision calls overlap.
  - Frontend 116 files / 665 tests, with lint clean on the changed files.
  - CDK 50 suites / 483 tests, and the type-check is clean. `async-rds-projection.test.ts` counted the RAG stack's SQS triggers (2), so it now names the three it expects, including the new DLQ trigger.
- **Offline dev synth against `HEAD`, both rounds together:**
  - MultimodalRagStack: the DLQ trigger and its permissions, the DLQ visibility timeout, the new environment variables, ingestion's timeout and retries, and a new image for ingestion, its failure function, enrichment and retrieval.
  - ObservabilityStack: the enrichment DLQ alarm replaced, and the dashboard reference updated.
  - ApiGatewayStack: the 7 shared-zip functions.

## 2026-12-15 — Finding: the failure reason broke the status API in dev (live `metadata` is TEXT); the large PDF itself finished

**Symptom (dev, after deploying the previous entry's changes at 22:18 UTC):** the wizard stayed at "Queued…" for the 939-page PDF, although ingestion and enrichment both ran.

**Root cause:**
- The status query read the reason with `metadata->>'processing_error'`. In live databases `Module_Files.metadata` is **TEXT**, not the `jsonb` declared in `CREATE TABLE`, and legacy rows may hold plain text.
- Every poll failed with `PostgresError: operator does not exist: text ->> unknown` (179 errors in 20 min). The wizard never received a status, so it kept its initial "Queued".
- `mark_failed`'s `COALESCE(metadata, '{}'::jsonb) || …` would have failed in the same way. Because status writes are best-effort, a failed file would silently never have been marked `failed`.
- The drift was already documented (`initializer.py` backfill comment; `instructorFunction.js`, "metadata column is TEXT"), but the previous entry missed it. The unit tests mock the database and only check SQL text.

**Fix:**
- The reason now has its own nullable column, `Module_Files.processing_error text`, declared in `CREATE TABLE` and added by the initializer's idempotent `ADD COLUMN IF NOT EXISTS` backfill. This supersedes the previous entry's "stored in `metadata`, no schema change".
- `mark_failed` writes `processing_error`, and the status API returns it only for `failed` files.
- Tests now assert that neither statement touches `metadata`, and that the initializer declares and backfills the column.

**Deploy order:**
- **Deploy `AILA-DBFlowStack` alone first** (`--exclusively`). Its initializer re-runs because `initializer.py` changed, and adds the column. Re-running is idempotent (ADR-017).
- Then deploy the other stacks.
- `cdk deploy --all` would deploy ApiGatewayStack and MultimodalRagStack before DBFlowStack, leaving a window in which the status query and `mark_failed` reference a missing column.

**The large PDF itself finished in dev.** Upload to `complete` took 17.3 min. The database reached `ingesting`, `enriching` and then `complete`; only the display broke.
- **Ingestion: 302.8 s** of 900, peak memory 520 MB. The old 300 s limit would have killed it.
  - Extraction 273.6 s, image upload about 27 s; persisting the IR was near-instant now that it holds image keys instead of bytes.
- **Enrichment: 730.8 s of 900 s (81%)**, peak memory 714 MB; loading the IR took 0.28 s.
  - Vision: 85 s wall clock for 300 calls (about 1.7 s each, 6 in parallel); 410 of the 710 images were over the cap.
  - Embeddings: 350.8 s for 12,460 units, 4 workers, 100% succeeded.
  - **pgvector storage: 284.7 s**, about 23 ms per row. It inserts one row at a time through the proxy, and the earlier capacity estimate (1,000–1,400 pages) left it out.
  - **With this, 1,000 pages is about the ceiling, not a margin.** Batching the inserts would leave room.

## 2026-12-15 — Finding: where the large-PDF time goes (939 pages, dev)

Measured on the dev run (ingestion 302.8 s, enrichment 730.8 s), with CloudWatch and a local profile of the same PDF (PyMuPDF 1.25.5, Python 3.12).

- **Ingestion extraction (273.6 s):**
  - `page.find_tables()` is **82%** of extraction locally (73 of 89 s). It runs on all 939 pages and finds 61 tables, all on pages with at least 2 horizontal and 2 vertical lines. The other steps are small: `get_text` 8%, image fitting 7%, page renders and `get_drawings` under 1% each.
  - The slowest pages, the index (pages 920–939), take 2.5–3.4 s each locally: about 270 horizontal lines, no vertical lines, and 5 large rectangles, but no tables.
  - **A pre-check on line and rectangle counts would skip only about 19% of table time.** The rectangles' sides count as table edges, so the index pages still qualify.
  - Lambda ran about 3× slower than the local profile (274 s against 89 s).
  - PyMuPDF isn't thread-safe and `find_tables` is pure Python, so only separate processes give real parallelism. Lambda has no `/dev/shm`, so that means `multiprocessing.Process` with `Pipe`, not `Pool` or `ProcessPoolExecutor`. Lambda's vCPUs scale with memory: about 1.15 at 2,048 MB, 6 at 10,240 MB.
- **Image upload (about 27 s):** 710 `put_object` calls run one after another.
- **Embeddings (350.8 s):**
  - Titan v2's own latency is about **50 ms**, but each unit took about 113 ms per worker. The rest is our overhead: a DynamoDB cache get and put per unit (the gateway endpoint is already in place), plus serialization.
  - Rate: 2,130 calls/min, about 95k tokens/min, about 45 tokens per call, 0 throttles.
  - **The Titan v2 quotas can't be raised** (6,000 requests/min, 300k tokens/min; `Adjustable: False`). Requests are the binding limit, so 12,460 units need at least about 2.1 min even at 100% of the quota, which is shared with chat. Faster embedding always means a bigger share of the quota.
- **pgvector storage (284.7 s):** one `INSERT` per row through the proxy, about 23 ms each. The dev database (t4g.micro) averaged only 22–30% CPU, with write IOPS of 40–90, so most of the time is round trips and per-statement overhead, not database work.
- **Vision (85 s):** 300 calls at about 1.7 s, 6 at a time. Haiku 4.5's quota (10,000 requests/min, 5M tokens/min) has plenty of headroom.

## 2026-12-15 — Decision: faster vision, embedding, image upload and row inserts; correction: storage time is the HNSW index, not round trips

Implemented on `dev`, not yet deployed.

- **Vision: 12 calls at a time** (was 6). That's about 420 calls/min: about 4% of Haiku 4.5's 10,000 requests/min and about 20% of its 5M tokens/min, both shared with chat. Expected: 85 s → about 45 s.
- **Embeddings: 6 workers** (was 4). Expected: about 55% of the Titan request quota during one large upload, and 351 s → about 235 s, assuming throughput scales with workers. Two large uploads at once will hit throttling, and the existing backoff handles it.
- **Image uploads: 8 at a time** (was one by one). The boto3 client is thread-safe, and each task touches only its own element. Expected: 27 s → about 4 s.
- **Row inserts: multi-row `INSERT`s of 50 rows**, same transaction and same `ON CONFLICT`. `retrieval_id`s are UUID4s, so no statement touches one row twice.
  - **Checked against a real database** (local Postgres 17.12 + pgvector, with the initializer's table and indexes): NUL stripping, the re-ingest DELETE+INSERT, the `ON CONFLICT` update and vector search all behave as before.

**Correction to the 2026-12-15 timing finding:** that entry blamed the 23 ms per row on round trips and statement overhead, because the dev database showed only 22–30% CPU. Wrong. One connection is one Postgres backend on one core (so 22–30% of 2 vCPUs is about half a core), plus disk reads for index pages. Locally, 2,000 rows added to a 3,000-row table, in ms per row:

| | 1 row/statement | 50 rows | 200 rows |
|---|---|---|---|
| Without HNSW | 3.4 | 2.2 | 1.5 |
| With HNSW | 9.8 | 7.8 | 10.2 |

The **HNSW index update dominates**, and batching can't remove it. On dev's t4g.micro (Graviton2, 1 GB RAM) it costs more than on a laptop. **Expected storage time with batching: 285 s → roughly 230–250 s, not the 30–60 s first estimated.** The batching saving in AWS is larger than in a local test, because each statement also saves a proxy and TLS round trip; the dev re-test will tell.

**Real levers for storage and embeddings, not done:**
- **Fewer, larger chunks.** This PDF produced 12,460 units at about 45 tokens each, essentially one per PDF text block. Merging adjacent blocks to a typical RAG chunk size would cut both embedding calls (requests/min is the binding quota) and HNSW inserts several-fold. But it changes retrieval granularity and answer quality, so it needs the eval harness first.
- **A larger database instance.** Prod is t3.medium (t4g.small after the P2.1 rebuild), so prod storage times will differ from dev's micro.
- **Parallel insert connections** are rejected: they would give up the single DELETE+INSERT transaction that keeps a file's existing vectors when a write fails (H5).

## 2026-12-15 — Finding: topic suggestions work in dev; second large-PDF run timings; storage is index-I/O-bound on dev's micro instance

**Topic extraction and suggestions work in dev:**
- Both uploads of the 939-page PDF stored 5 topics and 5 objectives in `Module_Files.metadata.topic_extraction`. Topics are written before `complete`, so the wizard never asks too early.
- `generate_topics` returned them both times (`direct-passthrough`, 1 file). The 22:48 call came 11 s after the status-API fix let the open wizard see `complete`.
- The two runs gave somewhat different topics, as LLM output will.

**Issues found in the code, not yet seen in dev:**
- `generateTopics.js` returns `processing` until *every* file in the module has topics. A `failed` file, or a completed file whose best-effort topic extraction failed, therefore blocks the module's suggestions for good. Failures are more common now: the page limit, and enrichment's dead-letter path.
- The wizard asks only once (`autoGenRef`) and counts `timed_out` as finished. A file still running when the 30-minute wizard timeout passes gets one early request, which returns `processing` and is never retried.
- Extraction reads only the first 15,000 characters (about 5–8 pages). It worked here because the table of contents is at the front; a long document without one gets topics from its opening pages only.

**Second dev run, same PDF, with 12 vision workers, 6 embedding workers, parallel uploads and batched inserts:**

| Stage | First run | Second run |
|---|---|---|
| Ingestion | 302.8 s | 284.3 s |
| Image upload | ~27 s | 3.6 s |
| Vision | 85 s | 42.8 s |
| Embeddings | 350.8 s | 107.8 s |
| Storage | 284.7 s | **342.2 s** |
| Enrichment total | 730.8 s | 502.3 s (56% of 900) |
| Upload to complete | 17.3 min | 13.2 min |

- **Embeddings were mostly cache hits:** only 296 Titan calls; 12,164 units came from the DynamoDB embedding cache because the text was identical. 107.8 s is therefore the re-upload speed; new content should take about 235 s at 6 workers (estimate).
- **Storage got slower** because the table now held the first run's 12,460 rows too. Read IOPS were 180–274 (27–119 on the first run), with about 106–111 MB of freeable memory: the HNSW index no longer fits in t4g.micro's memory. Batching can't help with that. It supports the P2.1 risk "HNSW index doesn't fit"; check index size against the planned instance class.
- **Regression:** enrichment's peak memory rose to 1,018 MB (from 714). The batched insert builds every row's vector string (about 20 KB each, about 250 MB) before inserting; building each batch as it's sent would avoid that.

## 2026-12-15 — Decision: topic suggestions skip failed files; the wizard waits for real completion; topics sample the whole document; inserts built per batch

Fixes the issues in the previous finding. Implemented on `dev`, not yet deployed.

- **`generateTopics.js`:**
  - Waits (`processing`) only while a file is `pending`, `processing`, `ingesting` or `enriching`. Topics come from the other files.
  - A `failed` file, or one without `topic_extraction` (extraction is best-effort), is skipped and logged, and its topics are ignored. If no file has topics, it returns `no_topics`; the wizard and EditModule ignore any response without topics.
  - New tests in `cdk/test/generate-topics.test.ts`; 5 of the 7 fail on the old code.
- **The wizard's `shouldAutoGenerate`:** only `complete` and `failed` count as finished; `timed_out` ("Still processing") doesn't. Those files are still polled, and the backend always ends at `complete` or `failed`.
- **Topic extraction reads the whole document within the same 15,000-character budget.**
  - A short document is used whole. A longer one gives its first 5,000 characters plus 10 excerpts spread evenly across the rest, separated by `[...]`; the prompt says so.
  - Elements are sorted back into document order by page and position, because `_enrich_with_cache` returns cached elements first. Fallback image text ("Image from page 3") is skipped.
  - `coverage` now uses the real document length (the old counter stopped counting at the budget), and `extraction_method` is `sampled_document` for long documents.
  - **Performance:** sampling the real 939-page PDF (12,586 blocks, 2.56M characters) takes 5 ms. Haiku's input is unchanged at 15,000 characters or fewer, so latency and cost are unchanged.
  - **Caught in testing:** the first version left `coverage` reading removed variables, a `NameError` that the best-effort handler would have swallowed, losing every file's topics. An existing test caught it.
- **`_store_in_pgvector` builds rows one batch at a time.** Measured on Postgres 17 + pgvector, 3,000 units: the extra Python memory peak fell from 63 MB to 3 MB, about 260 MB less for 12,460 units, at the same time (7.2 s). The real-database correctness checks still pass.

**Not addressed:** the wizard generates topics once. If an instructor uploads another file after the first suggestions, that file's topics aren't suggested automatically.

## 2026-12-15 — Decision: pin the Lambda base image by digest; dependency upgrades from the security review

**Security review** of this session's code changes (the 4 commits on `dev`): no vulnerabilities at high confidence. The known-vulnerability scan found the problems below. Details and verification are in `docs/security-dependency-audit.md` (2026-12-15).

- **Base image pinned by digest.** All four container Dockerfiles now use `FROM --platform=linux/amd64 public.ecr.aws/lambda/python:3.12@sha256:…`, refreshed with `scripts/update_lambda_base_image.py` (`--check` reports only).
  - **Why:** CDK names an image by a hash of its source folder and skips the build when ECR already has it. A newer base image never reaches Lambda, so the 2026-10-26 advice to `docker pull` before deploying only worked when the code also changed.
  - **Found:** the deployed images ran on a 2026-10-22 base, 27 OS packages behind (including openssl, glibc, curl, krb5 and libxml2).
  - **Pinning also makes builds reproducible:** a refresh is a deliberate, committed change that rebuilds all four images.
  - **Alternative rejected:** `docker pull` in `predeploy`, which doesn't trigger a rebuild.
- **`soupsieve>=4.0.0`** (CVE-2026-126190) in the RAG image. The image had 3.0.4 from the cached pip layer, although the floor allowed 4.x.
- **Frontend:** `react-router` ^8.5.4. `"overrides": {"katex": "$katex"}` so `rehype-katex` and `remark-math` use KaTeX 0.18.10; they asked for `^0.16`, which is affected, and rendered with 0.16 code under 0.18 CSS. `npm audit fix` updated `fast-xml-parser`. `npm audit` now reports 0.
  - A KaTeX rendering test now guards the override; the earlier tests didn't render math.
- **CDK:** `aws-cdk-lib` 2.279.0 and `@aws-cdk/aws-amplify-alpha` 2.279.0-alpha.0 (pinned exactly, in step), CLI `aws-cdk` 2.1150.0, `jest` 30.5.2, `ts-jest` 29.4.15.
  - The library upgrade's only template change (dev and prod, synthesized offline with 2.273 and 2.279) is new code for two CDK-internal custom-resource handlers: the Trigger provider and the VPC default security-group restriction. Nothing re-runs.
  - CDK `npm test`: 51 suites / 490 tests pass on 2.279.
  - **Accepted:** 18 moderate advisories in jest's `glob` / `minimatch` (development only; a fix needs a breaking `--force`).

## 2026-12-15 — Decision: authorization fixes from the whole-application security review

A whole-application review (not just the branch diff) found authorization gaps that the 2026-08-06 grep-based audit had missed. That audit counted AppSync as secure because it used `AuthorizationType.LAMBDA`, but its authorizer allowed every request. Five were fixed together:

1. **Instructor Lambdas outside `instructorFunction.js` didn't check course access:** `course_messages` (sqsFunction), `fetch_chatlogs`, `generate_presigned_url`, `get_all_files`, `delete_file` and `delete_module_s3`. Any instructor account with a course id could export that course's chat history or change its files, including after an admin switched their access off (B4).
   - **Decision:** one rule everywhere. In Node it's `accessControl.instructorHasCourseAccess`, now also behind `instructorFunction`'s central guard. In Python it's a new layer, `lambda/instructorAccessLayer` (`authorize_instructor`).
   - The identity comes from the authorizer only; chat-log routes reject an `instructor_email` that isn't the caller's, and exports are stored under the caller's own email.
   - `deleteModule` moved into the VPC, and `getChatLogsFunction` got the database settings, for the check.
   - **Drafts:** a module with `concept_id IS NULL` has no course link, so it's accepted, as in `instructorHasModuleAccess`. Linking drafts to a course would need a `course_id` column (schema migration), which was deferred.
2. **Email change → impersonation and role escalation.** The pool let users change `email` without verifying it, the new value appeared in the ID token, every API identifies users by that claim, and `adjustUserRoles` copied the database role for that email into Cognito groups.
   - **Decision:** `keepOriginal: { email: true }` (no replacement), so a change takes effect only after verification.
   - All four authorizers (three API Gateway, one AppSync) reject tokens without `email_verified: true`, and `adjustUserRoles` skips unverified emails.
   - **Rejected:** removing `email` from the client's write attributes, which would break sign-up (sign-up writes `email`).
   - **Checked before choosing the strict check:** prod has 155 users, and the only unverified one is UNCONFIRMED (can't sign in). Dev has one confirmed, admin-created account with no `email_verified` attribute; it will be locked out until an admin marks it verified.
3. **The AppSync authorizer allowed everyone.**
   - **Decision:** it now verifies the Cognito ID token (same pool, client, groups and verified-email rule), with the cache TTL capped at the token's remaining life.
   - The mutations are `@aws_iam` (IAM added as an additional mode). The chatbot and `sqsTrigger` sign with SigV4; `sqsTrigger` got `appsync:GraphQL` on `sendNotification`. The SPA sends the ID token (`services/appsyncRealtime.js`); `VITE_API_KEY` is gone.
   - **Not done:** per-session subscription filtering (a signed-in user who knows another session's UUID can still watch it). The possible approach is an enhanced subscription filter on a recipient field. It was deferred to keep the change testable offline.
4. **The chatbot didn't check enrolment or session ownership.**
   - **Decision:** one query per turn (`_caller_owns_session`) proves session → enrolment → user → active module → course, timed as `access_check_ms`.
   - A refusal returns 403 and streams nothing; the frontend ends the turn on 401/403. A database error fails closed (503, error streamed), after one reconnect retry for a stale warm connection.
   - The email comes only from the authorizer.
5. **Students could mark modules complete.** `update_module_score` trusted the `llm_verdict` relayed by the browser.
   - **Decision:** a `true` claim is accepted only if one of the caller's own sessions for the module has `module_complete = true` in SessionState. The chatbot saves it before streaming the verdict, on every path, so there's no race.
   - A `false` verdict, or an already-complete module, skips DynamoDB; scores only go up.
   - **Rejected:** having the chatbot write the score, because RDS projection is asynchronous and the UI refreshes the badge after this call.

**Verification:** CDK 55 suites / 532 tests; Python lambdas, chatbot (312), sqsTrigger (9) and multimodal_rag_v2 (1,184) pass; frontend 117 files / 676 tests, lint 0 errors, build OK. The offline dev synth against HEAD, both copies excluding ignored `__pycache__` files, changes only the intended resources. DBFlowStack doesn't change, so the initializer doesn't re-run.

**Deploy order matters for 3:** push the frontend first and let Amplify finish (the new SPA works with the old allow-all authorizer), then deploy the stacks. The other way round breaks streaming until the SPA updates. A browser with the old SPA cached loses streaming until it reloads.

**Still open (Low):**
- `delete_session` has no ownership check.
- `module_file_references` accepts other courses' file ids.
- Bearer tokens are logged (student authorizer event, `generatePreSignedURL` `log_event=True`).
- Access codes come from `Math.random()`.
- `preventUserExistenceErrors` is off.
- The undeployed `lambda/getPresignedURL` signs any key.
- The authorizers' module-level `responseStruct` grows per warm invocation.

## 2026-12-15 — Decision: the Low findings from the authorization review are fixed

Follow-up to the entry above. Its seven "still open" items are closed:

- **`delete_session`** runs `verifyStudentOwnsSession` (authorizer email) before any write and returns 403 otherwise.
- **`PUT module_file_references`:**
  - Every referenced file must belong to a module in the source module's course. One query checks it, and on any mismatch nothing changes (403).
  - A draft module has no course, so it can only clear its references. Both UI flows save references after `finalize_module`.
  - Ids must be UUIDs (400) before the `::uuid[]` cast; duplicates are dropped.
- **No Lambda logs its whole event:**
  - removed: the student authorizer's `console.log("event", event)`, `generatePreSignedURL`'s `log_event=True`, and `eventNotification`'s event dump, whose AppSync request headers include the publisher's SigV4 header and session token
  - API Gateway data tracing and AppSync verbose content were already off
  - `cdk/test/security-guardrails.test.ts` fails if any of these patterns returns; it was checked against the old files
  - Tokens already in the logs expired within an hour (ID tokens last 1 h; refresh tokens were never logged)
- **Access codes use a CSPRNG:** `crypto.randomInt` in `instructorFunction` and `duplicateHelpers`, and `crypto.getRandomValues` with rejection sampling (bytes < 252) in the admin UI.
- **`preventUserExistenceErrors: true`** on the app client (in-place update):
  - Sign-in with an unknown email fails like a wrong password.
  - Password reset and code resend act as if a code was sent.
  - Login.jsx shows Cognito's message, so no UI change was needed.
  - **Accepted residual:** sign-up still says an account exists (Cognito can't hide that while self-sign-up is open).
- **`lambda/getPresignedURL` deleted** (never deployed). Old mentions under `docs/completed-work` are left as history.
- **AppSync chat streams are per owner.**
  - The chatbot sets `recipient` on every chunk to the caller's Cognito sub (authorizer `userId`), set at the start of every invocation.
  - A JS resolver on `Subscription.onChatChunk` (`cdk/graphql/resolvers/onChatChunk.js`) adds an enhanced subscription filter: `session_id = arg AND recipient = the subscriber's sub` (from the Lambda authorizer's `resolverContext`).
  - Someone who knows another session's id receives nothing. No database lookup is needed, and the recipient can be set before the access check because it only ever matches the caller.
  - The mutation must select `recipient`, because the filter reads the mutation's selection set.
  - Checked with AppSync's EvaluateCode API in dev (stateless): the runtime accepts the code, builds one filter group with both conditions, and returns Unauthorized without an identity.
  - `onNotify` is unchanged: its `request_id` is a `crypto.randomUUID()` known only to the requesting browser.
- **Found while verifying:** `cdk/.gitignore` ignores `*.js` outside `lambda/`, so the resolver file would never have been committed. A clean clone would then have failed to synthesize. An exception was added: `!graphql/resolvers/*.js`.

**Verification:** CDK 58 suites / 555 tests; `tsc` clean. Python: all Lambda folders, chatbot (317) and sqsTrigger (9) pass. Frontend: 117 files / 679 tests, lint 0 errors, build OK. Offline dev synth against the previous commit: the only changes are the new resolver, the schema, `PreventUserExistenceErrors: ENABLED`, and code-only updates to the edited Lambdas. DBFlowStack doesn't change.

**Deploy note:** while the stacks deploy, the chatbot and the AppSync schema update at different times. A new chatbot against the old schema gets "unknown argument recipient"; an old chatbot against the new filter has its chunks dropped. For those few minutes, replies arrive only through the POST response, or show the retry banner on turns longer than 29 s. Logs show "AppSync refused chat chunk". It clears when both stacks finish.

## 2026-12-15 — Decision: math engine safe parser, course-bound module ids, CSV formulas, security headers, HTML downloads, authorizer responses

Fixes for the findings of a follow-up security review.

1. **High: the math engine ran student-supplied Python.**
   - **Finding:** SymPy's `parse_expr` runs Python `eval`, and its default namespace includes the built-ins. A chat message such as "find the determinant of [[`__import__(chr(111)+chr(115)).getpid()`,0],[0,1]]" returned the process id. This was reproduced locally on the compute path and on `compare_expressions` (formula comparison from retrieval). The validator's entry regex allowed `_ . ( ) +` and letters. `compare.py`'s comment called its parsing "safe". It wasn't.
   - **Decision:** one parser, `cdk/math_compute/src/safe_parse.py`, used by every parse in `compute.py`, `step_generator.py`, `verifier.py`, `rewrite_rules.py` and `compare.py`; the validator uses its check. It has four independent checks:
     - a 500-character limit;
     - a character allowlist (letters, digits, space, `+ - * / ^ ( ) . ,`; no `_`, quotes, brackets or `=`) and no `.` followed by a letter;
     - names must be a listed math function or constant, or a variable of up to 8 letters/digits; Python keywords and the parser's helper names (`Symbol`, `Function`, …) are refused;
     - `parse_expr` gets a namespace of only those SymPy objects plus `__builtins__: {}`. Without that key Python's `eval` inserts the real built-ins.
   - Brackets (matrix steps in `rewrite_rules`) are split outside SymPy by `safe_parse_structured`, so the parser never sees them.
   - The verifier re-parses SymPy's printed results, so the list includes the forms SymPy prints (`Piecewise`, `Ne`, `Integral`, `Derivative`, `erf`, `Si`, `lowergamma`, …). A round-trip check over common integrals and derivatives passes, except `exp_polar` (it has an underscore). There, the verifier takes its existing "skipped" path.
   - **Rejected:** tightening only the validator regex (compute and compare don't go through it); sandboxing SymPy in a subprocess (heavier, and still needs input filtering).
   - **Stop-gap not applied:** setting the math Lambda's reserved concurrency to 0 was suggested in the review. It's an AWS change and wasn't made from this session.
   - **Behavior change:** subscripted names such as `a_11` are now refused (they parsed before). Allowing a narrow `letters_digits` form would be safe with the namespace check, but the review asked for no `_`.
   - **Still open (Low):** exponent towers such as `9^9^9^9` still evaluate at parse time and run until the Lambda timeout. That limits the math feature's availability; it doesn't run code.
2. **Medium/Low: module ids weren't tied to the checked course.**
   - `create_module` and `finalize_module`: the `concept_id` must be in the course checked for `course_id`.
   - `edit_module`: the target concept must be in the module's current course. A draft (no course) can't be edited there.
   - `cleanup_module`: a module that has a concept must be in `course_id`.
   - `validate_prompt` (module scope): `module_id` must be a UUID and in `course_id`.
   - Each refusal is a 403, and nothing is written.
   - **Accepted residual (unchanged):** draft modules (`concept_id IS NULL`) have no course link, so cleanup and validation still accept them (server-generated ids, known only to the creating browser). Linking drafts needs a `course_id` column.
3. **Medium-low: spreadsheet formulas in exports.** The chat-log CSV (`sqsTrigger` `write_to_csv`) prefixes `'` to any text cell starting with `=`, `+`, `-`, `@`, tab or CR. The Insights tab's client-side analytics CSV does the same, for module names, and now also quotes cells containing CR.
4. **Low: security headers (Amplify `CustomHeaders`):**
   - HSTS (1 year, `includeSubDomains`), `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'; object-src 'none'; base-uri 'self'`, `nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`.
   - **Found:** on dev, SPA deep links (`/login/`) are served by the 404 rewrite and got none of the `/index.html` headers. So a `**` pattern is needed.
   - AWS's current docs don't say how overlapping patterns combine. Each pattern therefore carries the full set: specific patterns first, `**` last. That is correct if Amplify merges matches or takes the first match. If it takes the last match, `/index.html` would lose its `Cache-Control`; check after deploying (below).
   - **Not done:** a full CSP (script/connect/img/frame sources for API Gateway, Cognito, AppSync and S3). It needs testing in a browser; a `Report-Only` rollout first is the likely path.
5. **Low: uploaded HTML opened as a live page.** Presigned GETs for `html`/`htm` (and `xhtml`, `xht`, `svg`, `xml`, if ever allowed) carry `response-content-disposition: attachment` with the user-facing file name, and `response-content-type: application/octet-stream`. This covers `GET /student/file_url`, `GET /student/figure_url` (`lambda/lib/downloadOverrides.js`) and the instructor file list (`getFilesFunction`). In the student reference panel an HTML file now downloads, as DOCX/PPTX already did.
6. **Reliability: authorizer responses.** The three API Gateway authorizers built their response in one module-level object and pushed a statement per warm call, so the policy grew without bound. Each call now returns a new one-statement policy.

**Verification:** math engine 279 tests (65 new, including the reported payload through the handler, compute without the validator, and compare); the reported payload now returns `validation_failed` / `parse_failed`. sqsTrigger 16, getFilesFunction 13. CDK 60 suites / 590 tests (the new module-route tests fail against the old `instructorFunction.js`); `tsc` clean. Frontend 117 files / 680 tests, lint 0 errors, build OK. Offline dev synth against `HEAD` (clean copies, no ignored files): Amplify `CustomHeaders`, the `lambda/lib` functions (shared asset), the three authorizers, GetFilesFunction, SQSTrigger and math compute change; DBFlowStack doesn't.

**After deploying to dev, check the headers:** `curl -sSI https://ocelia-dev.arts.ubc.ca/index.html`, `/login/` and one `/assets/*.js`. Expect the security headers on all three, `no-cache` still on index.html and `immutable` still on the asset. The Python tests ran in a uv-made Python 3.12 venv; `cdk/.venv` points at a removed Python 3.13.

## 2026-12-16 — Decision: fixes from the December security audit (M1–M5, L1–L11)

A full static review (the "AI Learning Assistant security audit" doc) found no critical or high issues, 6 medium and 11 low. All except M6 (MFA, still open) are fixed in code. Phases are independent; each was tested on its own.

**Phase 1, no change for legitimate users**
- **M4:** the student, instructor and admin Lambdas logged every response body (chat transcripts, names, emails, access codes, presigned URLs). They now log route, status and duration only. `security-guardrails.test.ts` fails if response or result dumps return (checked against the old files).
- **L1:** post-confirmation assigns only `student` or `instructor`; a stale `admin` row is never copied into Cognito. On a password-reset confirmation it adds a group only if the account has none (the old self-heal, without putting admins in `student`).
- **L2:** `MarkdownMessage` never renders images from model output (alt text stays). Course files reach the model, so a planted instruction could make it emit an image URL carrying the student's messages.
- **L3:** the three authorizer invoke permissions now have `sourceArn` = this API's `authorizers/*`. Removed: the notification Lambda's grant to the Lambda service principal and the messages queue's resource policy (both left from V1; senders use their own roles).
- **L6:** catch-all errors return `{"error":"Bad request"}`, not the error's text (Postgres messages named types and columns).
- **L8:** chat-log exports expire after 30 days (decision: instructors can re-export any time); the worker deletes its `/tmp` CSV.
- **L10:** `lambda/lib/inputLimits.js` refuses oversized text before any route (names 200, file names 255, prompts 10,000, other query values 500, key_topics 50 × 200). The admin Lambda ships its own copy; a test fails if the two drift. The chatbot caps messages at 4,000 and session names at 200. All above the UI's own caps.
- **L5 (part):** removed the dead `/instructor/events_notify` route, `CUSTOM_AUTH`, the chatbot's DynamoDB `CreateTable/ListTables/DescribeTable`, browser CORS on the two legacy buckets, and the `/style-guide` and `/gallery` routes from production builds (`import.meta.env.DEV`; e2e runs on the dev server).

**Phase 2, access and privilege**
- **M1:** an Inactive course (`course_student_access = FALSE`) now cuts its students off. One condition everywhere: `c.course_student_access = TRUE OR (e.enrolment_type = 'instructor' AND e.access_enabled IS NOT FALSE)`. It's in `verifyStudentAccess`, `verifyStudentOwnsSession`, the new `studentCanUseCourse` (central guard for the 8 course-scoped student routes), the chatbot's `_SESSION_ACCESS_SQL` and deleteLastMessage. **Why the instructor exception:** instructors preview the student view while a course is Inactive. Before, Inactive only hid the course from the list and blocked new enrolments.
- **M5:** the upload-URL Lambda and orphan cleanup used the RDS **master** secret; the admin Lambda and both Cognito triggers used the table creator (CREATE on the schema). All five now use `secretPathUser` (`readwrite`, DML only), with IAM narrowed to match. They only touch initializer-created tables, which `readwrite` covers; the legacy `langchain_*` cleanup already tolerates errors. The master secret is now the initializer's alone.

**Phase 3, chatbot integrity and cost**
- **M2:**
  - The evaluator prompt fences the answer in `<student_answer>` and says it's untrusted. Any tag in the text that would close the fence is neutralized.
  - A turn whose **input** the guardrail blocks now restores the state from before grading (`copy.deepcopy` before Step 4) and doesn't count as an interaction. Output blocks still count, as before (the completion-latch fix).
  - The topic-name substring rule now counts only on turns the evaluator scored correct or partial (decision; spec `module-completion-evidence` §2.2 would remove it entirely). Before, ~5 messages pasting the topic list, or an injected instruction, reached completion.
- **M3:**
  - New `chatRateLimitTable`: one item per user (Cognito sub) per clock hour, TTL `expires_at`, conditional `ADD`. The chatbot role may only `UpdateItem` on it.
  - `CHAT_TURNS_PER_HOUR=100`, checked after the access check and before any model call. Over the limit returns 429 plus `Retry-After`, and the chat shows when the student can continue.
  - The limiter fails **open** on DynamoDB errors: it's a cost control, not an access control.
  - `chatbotReservedConcurrency` in the sizing profile: prod 200 (≈1,300 turns/min, above the Sonnet ceiling), dev none (its account limit is unknown).
  - Alarm `AILA-<env>-Chat-RateLimit` (≥10 refusals in 5 min → Critical). A threshold on refusals needs no tuning, unlike a spend threshold.
  - **Load tests** must give each virtual user its own account or raise the limit (guide updated).

**Phase 4, uploads (L4)**
- Uploads are a presigned **POST** with `content-length-range` 1..200 MB (the ingestion limit) and a pinned Content-Type. The response carries `upload: {url, fields}` and no longer `presignedurl`.
- The key uses canonical UUIDs. The file-name fallback key is gone: no file row means no URL (500). File names longer than 255 characters or containing control characters get a 400.
- IR bucket CORS is GET/HEAD/POST (PUT removed).
- The SPA hook checks the size first and handles both response shapes, so **deploy the frontend first**. A browser still on the old SPA after the backend deploys fails uploads until it reloads.

**Phase 5, deployed separately**
- **L11:** all 19 Python proxy connections use `sslmode=verify-full sslrootcert=/etc/pki/tls/certs/ca-bundle.crt`, and Node uses `ssl: 'verify-full'`.
  - The bundle path and its Amazon Root CA 1–4 were checked in the pinned base image. Node 24's built-in store has the same roots.
  - AWS documents ACM certificates for RDS Proxy and Amazon Trust Services roots for verifying modes. It doesn't confirm hostname matching on the default endpoint: **test in dev**.
  - The initializer connects straight to the instance (RDS CA, not in the bundle) and stays on `require`.
- **L9:** emails compare in lower case.
  - The four authorizers pass a lower-cased email.
  - Student, instructor and admin Lambdas lower-case every `*email` query parameter before the identity guard (`lambda/lib/emails.js`). sqsFunction, the Python access layer, getChatLogs, deleteLastMessage and the chatbot lower-case too.
  - The initializer lower-cases stored addresses, skipping any that would collide, and logs counts only. `chatlogs_notifications` follows through its ON UPDATE CASCADE foreign key. It also adds index `idx_users_email_lower`.
  - **Why the triggers match case-insensitively:** DBFlowStack deploys after ApiGatewayStack, so for a few minutes stored mixed-case rows aren't migrated yet. Without case-insensitive matching, adjustUserRoles would self-heal a duplicate lower-case row and strand that user's enrolments. Both triggers therefore use `lower(user_email)` and never insert an address that exists in another case.
  - During that window, request Lambdas return "not found" for users whose stored email is mixed case.
  - The pool stays case-sensitive: `signInCaseSensitive` can't change in place.
- **L5 (rest):**
  - Deleted the identity pool, its role attachment and the four group roles (student, instructor, admin, techadmin). The groups lose `RoleArn`; `VITE_IDENTITY_POOL_ID` left the Cognito secret and Amplify.
  - The app client now allows SRP plus `ADMIN_USER_PASSWORD_AUTH` (IAM-gated) instead of `USER_PASSWORD_AUTH`. The load-test guide now uses `admin-initiate-auth`.
  - Security Hub Cognito.2 becomes not applicable.
- **L7:**
  - The `params-only` validator's keys ended in a stray quote, so API Gateway validated nothing. Fixed.
  - Every declared required query parameter was checked against what the SPA sends and what each Lambda requires. Five were required in the spec but not in code: `module_name` on four file routes, and `llm_verdict`. They're now optional, so the validator only refuses requests the Lambdas already refuse.
  - **API CORS stays `*` (accepted):** bearer tokens, not cookies; restricting would mean VTL in 78 mock preflights.

**Verification:**
- Python: chatbot 347 (30 new); sqsTrigger 19; the 8 zip Lambdas with tests 90; initializer 56.
- multimodal_rag_v2 1,184; math 279.
- Frontend: 118 files / 690 tests; lint 0 errors (23 warnings, unchanged); build OK, and the dev pages are absent from it.
- CDK: 65 suites / 686 tests (6 new suites); `tsc` clean.
- Offline dev synth of a clean copy against `HEAD` changes only the intended resources. DatabaseStack, VpcStack and math compute are unchanged. DBFlowStack's initializer changes, so it **re-runs** and migrates emails.
- Prod synth: chatbot `ReservedConcurrentExecutions` 200.

**Before deploying:**
1. Run the two read-only queries in `docs/guides/securityGuide.md` §15.5 in dev and prod. Any address stored in two cases needs a manual merge first, or those users lose access after L9.
2. Push the frontend and let Amplify finish. Then deploy `AmplifyStack` alone first, then everything:
   `npx cdk deploy AILA-AmplifyStack --exclusively -c environment=<env> --parameters AILA-AmplifyStack:githubRepoName=AI-Learning-Assistant`, then `npm run deploy` (or `deploy:prod`).
   **Why:** the deployed AmplifyStack imports the identity pool's export (`VITE_IDENTITY_POOL_ID`). ApiGatewayStack deploys first and can't delete an export still in use; dev failed with "Cannot delete export … identitypool … in use by AILA-AmplifyStack" and rolled back. By then MultimodalRagStack had already updated, so dev ran the new chatbot and IR-bucket CORS (no PUT) against the old API stack until the second deploy: uploads failed in that window. No other export is affected; the new AmplifyStack imports only exports that already exist.
3. In dev, check:
   - sign-in (triggers on `readwrite` and verify-full)
   - a chat turn
   - a file upload and its processing
   - a chat-log export
   - an admin elevate
   - Lambda logs for certificate or hostname errors
   - the initializer log line `Lower-cased N user email(s)`
   - an Inactive course refusing a student while its instructor can still preview

**Still open:** M6 (MFA, a policy decision), I1–I4 in the audit doc.
