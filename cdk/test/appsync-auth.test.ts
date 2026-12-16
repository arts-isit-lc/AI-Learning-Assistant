/**
 * AppSync realtime API authorization.
 *
 * The authorizer used to return { isAuthorized: true } for every request, so
 * anyone with the public endpoint could subscribe to any chat session's stream
 * or inject messages into it. Now:
 *   - subscribers must present a valid Cognito ID token with a verified email
 *     (lambda/lib/appsync.js),
 *   - publishing (sendChatChunk, sendNotification) is IAM-only (@aws_iam), and
 *     only the chatbot and the export worker are granted it.
 *
 * Part 1 exercises the authorizer handler with aws-jwt-verify mocked. Part 2
 * checks the synthesized template and the schema.
 */
import * as fs from "fs";
import * as path from "path";
import { Template } from "aws-cdk-lib/assertions";
import { createTestStacks } from "./helpers/stack-setup";

const mockVerify = jest.fn();
const mockCreate = jest.fn((_opts: any) => ({ verify: mockVerify }));

jest.mock(
  "aws-jwt-verify",
  () => ({ CognitoJwtVerifier: { create: (opts: any) => mockCreate(opts) } }),
  { virtual: true }
);

function loadHandler() {
  let handler: any;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    handler = require("../lambda/lib/appsync.js").handler;
  });
  return handler;
}

const nowSec = () => Math.floor(Date.now() / 1000);

describe("AppSync authorizer handler", () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    mockVerify.mockReset();
    mockCreate.mockClear();
    process.env.USER_POOL_ID = "ca-central-1_TEST";
    process.env.USER_POOL_CLIENT_ID = "client-id";
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => warnSpy.mockRestore());

  it("authorizes a valid ID token with a verified email", async () => {
    mockVerify.mockResolvedValue({
      sub: "user-sub",
      email: "student@ubc.ca",
      email_verified: true,
      exp: nowSec() + 3600,
    });

    const resp = await loadHandler()({ authorizationToken: "id.token.jwt" });

    expect(resp.isAuthorized).toBe(true);
    expect(resp.resolverContext).toEqual({ userId: "user-sub", email: "student@ubc.ca" });
    expect(resp.ttlOverride).toBe(300);
    expect(mockVerify).toHaveBeenCalledWith("id.token.jwt");
    // Same pool, client, token type and groups as the API Gateway authorizers.
    expect(mockCreate).toHaveBeenCalledWith({
      userPoolId: "ca-central-1_TEST",
      clientId: "client-id",
      tokenUse: "id",
      groups: ["student", "instructor", "admin"],
    });
  });

  it("passes the email on in lower case (security review L9)", async () => {
    mockVerify.mockResolvedValue({ sub: "s", email: "Student@UBC.ca", email_verified: true, exp: nowSec() + 600 });

    const resp = await loadHandler()({ authorizationToken: "id.token.jwt" });

    expect(resp.resolverContext).toEqual({ userId: "s", email: "student@ubc.ca" });
  });

  it("never caches past the token's expiry", async () => {
    mockVerify.mockResolvedValue({ sub: "s", email: "e@ubc.ca", email_verified: true, exp: nowSec() + 42 });

    const resp = await loadHandler()({ authorizationToken: "id.token.jwt" });

    expect(resp.isAuthorized).toBe(true);
    expect(resp.ttlOverride).toBeLessThanOrEqual(42);
    expect(resp.ttlOverride).toBeGreaterThan(30);
  });

  it("refuses the old placeholder API key value", async () => {
    mockVerify.mockRejectedValue(new Error("Invalid JWT"));

    const resp = await loadHandler()({ authorizationToken: "API_KEY=undefined" });

    expect(resp).toEqual({ isAuthorized: false });
  });

  it("refuses a request without a token", async () => {
    expect(await loadHandler()({})).toEqual({ isAuthorized: false });
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it("refuses a token whose email is not verified", async () => {
    mockVerify.mockResolvedValue({ sub: "s", email: "victim@ubc.ca", email_verified: false, exp: nowSec() + 3600 });

    expect(await loadHandler()({ authorizationToken: "id.token.jwt" })).toEqual({ isAuthorized: false });
  });

  it("refuses an already-expired token", async () => {
    mockVerify.mockResolvedValue({ sub: "s", email: "e@ubc.ca", email_verified: true, exp: nowSec() - 1 });

    expect(await loadHandler()({ authorizationToken: "id.token.jwt" })).toEqual({ isAuthorized: false });
  });
});

describe("AppSync API wiring", () => {
  let apiTemplate: Template;

  beforeAll(() => {
    apiTemplate = createTestStacks().apiTemplate;
  });

  it("uses the Lambda authorizer by default and IAM as the additional mode", () => {
    const apis = apiTemplate.findResources("AWS::AppSync::GraphQLApi");
    const api = Object.values(apis)[0] as any;
    expect(api.Properties.AuthenticationType).toBe("AWS_LAMBDA");
    expect(api.Properties.AdditionalAuthenticationProviders).toEqual([
      { AuthenticationType: "AWS_IAM" },
    ]);
  });

  it("gives the authorizer the user pool and client ids and the jwt layer", () => {
    const fns = apiTemplate.findResources("AWS::Lambda::Function", {
      Properties: { Handler: "appsync.handler" },
    });
    const fn = Object.values(fns)[0] as any;
    expect(fn).toBeDefined();
    expect(Object.keys(fn.Properties.Environment.Variables).sort()).toEqual(
      ["USER_POOL_CLIENT_ID", "USER_POOL_ID"].sort()
    );
    expect(fn.Properties.Layers).toHaveLength(1);
  });

  it("lets the export worker publish sendNotification", () => {
    const policies = apiTemplate.findResources("AWS::IAM::Policy");
    const grantsSendNotification = Object.values(policies).some((p: any) =>
      (p.Properties.PolicyDocument.Statement as any[]).some(
        (st) =>
          st.Action === "appsync:GraphQL" &&
          JSON.stringify(st.Resource).includes("types/Mutation/fields/sendNotification")
      )
    );
    expect(grantsSendNotification).toBe(true);
  });
});

describe("GraphQL schema authorization directives", () => {
  const schema = fs.readFileSync(path.join(__dirname, "..", "graphql", "schema.graphql"), "utf8");

  it("makes both publishing mutations IAM-only", () => {
    expect(schema).toMatch(/sendNotification\([^)]*\): Notification @aws_iam/);
    expect(schema).toMatch(/\): ChatChunk @aws_iam\s*\n\s*}/);
  });

  it("lets subscribers (Lambda auth) and the publisher (IAM) read the payload types", () => {
    expect(schema).toContain("type Notification @aws_iam @aws_lambda {");
    expect(schema).toContain("type ChatChunk @aws_iam @aws_lambda {");
  });

  it("keeps subscriptions on the Lambda authorizer", () => {
    expect(schema).toMatch(/onNotify[\s\S]*?@aws_subscribe\(mutations: \["sendNotification"\]\)\s*@aws_lambda/);
    expect(schema).toMatch(/onChatChunk[\s\S]*?@aws_subscribe\(mutations: \["sendChatChunk"\]\)\s*@aws_lambda/);
  });
});

describe("Per-owner chat stream delivery (onChatChunk resolver)", () => {
  const resolverPath = path.join(__dirname, "..", "graphql", "resolvers", "onChatChunk.js");
  const schema = fs.readFileSync(path.join(__dirname, "..", "graphql", "schema.graphql"), "utf8");

  // Load the APPSYNC_JS resolver with stand-ins for @aws-appsync/utils. The
  // runtime itself was also checked with AppSync's EvaluateCode API.
  function loadResolver() {
    const source = fs
      .readFileSync(resolverPath, "utf8")
      .replace(/^import .*$/m, "")
      .replace(/export function/g, "function");
    const filters: any[] = [];
    const util = {
      unauthorized: () => {
        throw new Error("Unauthorized");
      },
      transform: { toSubscriptionFilter: (f: any) => ({ converted: f }) },
    };
    const extensions = { setSubscriptionFilter: (f: any) => filters.push(f) };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const mod = new Function("util", "extensions", `${source}\nreturn { request, response };`)(util, extensions);
    return { ...mod, filters };
  }

  it("filters on the session AND the subscriber's own Cognito sub", () => {
    const { response, filters } = loadResolver();
    const result = response({
      args: { session_id: "s1" },
      identity: { resolverContext: { userId: "sub-1", email: "a@ubc.ca" } },
    });

    expect(result).toBeNull();
    expect(filters).toEqual([
      { converted: { session_id: { eq: "s1" }, recipient: { eq: "sub-1" } } },
    ]);
  });

  it("refuses a subscription with no authorizer identity", () => {
    const { response, filters } = loadResolver();
    expect(() => response({ args: { session_id: "s1" }, identity: {} })).toThrow("Unauthorized");
    expect(() => response({ args: { session_id: "s1" } })).toThrow("Unauthorized");
    expect(filters).toHaveLength(0);
  });

  it("is attached to Subscription.onChatChunk with the APPSYNC_JS runtime", () => {
    const template = createTestStacks().apiTemplate;
    const resolvers = template.findResources("AWS::AppSync::Resolver", {
      Properties: { TypeName: "Subscription", FieldName: "onChatChunk" },
    });
    const resolver = Object.values(resolvers)[0] as any;
    expect(resolver).toBeDefined();
    expect(resolver.Properties.Runtime).toEqual({ Name: "APPSYNC_JS", RuntimeVersion: "1.0.0" });
  });

  it("declares recipient on the payload type and the publishing mutation", () => {
    expect(schema).toMatch(/type ChatChunk @aws_iam @aws_lambda \{[\s\S]*?\n  recipient: String\n/);
    expect(schema).toMatch(/sendChatChunk\(\s*session_id: String!\s*recipient: String/);
  });
});
