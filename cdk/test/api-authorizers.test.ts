/**
 * Handler tests for the three API Gateway authorizers (student, instructor,
 * admin): they accept only tokens whose email is verified.
 *
 * Every API identifies the caller by the ID token's email claim. Before the user
 * pool's keepOriginal setting, a user could change their email to someone
 * else's without verifying it and the new value appeared in their token. The
 * authorizers now refuse such tokens outright.
 *
 * aws-jwt-verify (a Lambda layer) and the Secrets Manager SDK (Lambda runtime)
 * are mocked virtually; each authorizer is loaded fresh per test because it
 * keeps its verifier at module level.
 */
export {};

const mockVerify = jest.fn();

jest.mock(
  "aws-jwt-verify",
  () => ({ CognitoJwtVerifier: { create: jest.fn(() => ({ verify: mockVerify })) } }),
  { virtual: true }
);

jest.mock(
  "@aws-sdk/client-secrets-manager",
  () => ({
    SecretsManagerClient: class {
      async send() {
        return {
          SecretString: JSON.stringify({
            VITE_COGNITO_USER_POOL_ID: "ca-central-1_TEST",
            VITE_COGNITO_USER_POOL_CLIENT_ID: "client-id",
          }),
        };
      }
    },
    GetSecretValueCommand: class {
      constructor(public input: any) {}
    },
  }),
  { virtual: true }
);

const AUTHORIZERS = [
  ["student", "../lambda/studentAuthorizerFunction/studentAuthorizerFunction.js"],
  ["instructor", "../lambda/instructorAuthorizerFunction/instructorAuthorizerFunction.js"],
  ["admin", "../lambda/adminAuthorizerFunction/adminAuthorizerFunction.js"],
] as const;

const event = {
  authorizationToken: "header.payload.signature",
  methodArn: "arn:aws:execute-api:ca-central-1:123456789012:abc123/prod/GET/student/course",
};

function loadHandler(path: string) {
  let handler: any;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    handler = require(path).handler;
  });
  return handler;
}

let logSpy: jest.SpyInstance;
let errSpy: jest.SpyInstance;

beforeEach(() => {
  mockVerify.mockReset();
  logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
});

describe.each(AUTHORIZERS)("%s authorizer", (_name, path) => {
  it("allows a valid token with a verified email and passes the email on", async () => {
    mockVerify.mockResolvedValue({ sub: "user-sub", email: "prof@ubc.ca", email_verified: true });

    const resp = await loadHandler(path)(event);

    expect(resp.principalId).toBe("user-sub");
    expect(resp.context).toEqual({ userId: "user-sub", email: "prof@ubc.ca" });
    expect(resp.policyDocument.Statement[0]).toMatchObject({
      Action: "execute-api:Invoke",
      Effect: "Allow",
    });
  });

  it("passes the email on in lower case (security review L9)", async () => {
    mockVerify.mockResolvedValue({ sub: "user-sub", email: " Prof.Smith@UBC.ca ", email_verified: true });

    const resp = await loadHandler(path)(event);

    expect(resp.context).toEqual({ userId: "user-sub", email: "prof.smith@ubc.ca" });
  });

  it("rejects a token whose email is not verified", async () => {
    mockVerify.mockResolvedValue({ sub: "user-sub", email: "victim@ubc.ca", email_verified: false });

    await expect(loadHandler(path)(event)).rejects.toThrow("Unauthorized");
  });

  it("rejects a token with no email_verified claim", async () => {
    mockVerify.mockResolvedValue({ sub: "user-sub", email: "prof@ubc.ca" });

    await expect(loadHandler(path)(event)).rejects.toThrow("Unauthorized");
  });

  it("returns a one-statement policy on every warm invocation", async () => {
    // Regression: the response used to be a module-level object, and each call
    // pushed one more statement onto it, so the policy grew per warm invocation.
    const handler = loadHandler(path);
    mockVerify.mockResolvedValueOnce({ sub: "sub-1", email: "a@ubc.ca", email_verified: true });
    const first = await handler(event);
    mockVerify.mockResolvedValueOnce({ sub: "sub-2", email: "b@ubc.ca", email_verified: true });
    await handler(event);
    mockVerify.mockResolvedValueOnce({ sub: "sub-3", email: "c@ubc.ca", email_verified: true });
    const third = await handler(event);

    expect(third.policyDocument.Statement).toHaveLength(1);
    expect(third.policyDocument.Statement[0].Resource).toBe(
      "arn:aws:execute-api:ca-central-1:123456789012:abc123/prod*"
    );
    expect(third.context).toEqual({ userId: "sub-3", email: "c@ubc.ca" });
    // An earlier caller's response isn't changed by later calls.
    expect(first).not.toBe(third);
    expect(first.context).toEqual({ userId: "sub-1", email: "a@ubc.ca" });
  });

  it("rejects a token that fails verification", async () => {
    mockVerify.mockRejectedValue(new Error("Invalid signature"));

    await expect(loadHandler(path)(event)).rejects.toThrow("Unauthorized");
  });
});
