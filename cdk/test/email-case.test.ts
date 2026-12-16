/**
 * Security review L9: emails compare in lower case everywhere.
 *
 * The user pool is case-sensitive, so a token's email keeps the case typed at
 * sign-up while "Users".user_email is matched exactly. The authorizers now pass
 * a lower-case email (api-authorizers / appsync-auth tests), and every request
 * Lambda lower-cases the email query parameters before its identity guard and
 * its queries.
 */
export {};

type Call = { text: string; values: any[] };
const mockCalls: Call[] = [];
const mockSql: any = (strings: TemplateStringsArray, ...values: any[]) => {
  mockCalls.push({ text: strings.join("?"), values });
  return Promise.resolve([]);
};
mockSql.unsafe = (s: string) => s;

jest.mock("../lambda/lib/lib.js", () => ({
  initializeConnection: jest.fn(async () => {
    (global as any).sqlConnection = mockSql;
  }),
}));
jest.mock("../lambda/adminFunction/libadmin.js", () => ({
  initializeConnection: jest.fn(async () => {
    (global as any).sqlConnectionTableCreator = mockSql;
  }),
}));
jest.mock("../lambda/lib/validatePrompt.js", () => ({ validatePrompt: jest.fn() }));
jest.mock("../lambda/lib/generateTopics.js", () => ({ generateModuleTopics: jest.fn() }));
jest.mock(
  "@aws-sdk/client-s3",
  () => ({ S3Client: class {}, GetObjectCommand: class {}, CopyObjectCommand: class {}, ListObjectsV2Command: class {}, DeleteObjectsCommand: class {} }),
  { virtual: true }
);
jest.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: jest.fn() }), { virtual: true });
jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock(
  "@aws-sdk/lib-dynamodb",
  () => ({ DynamoDBDocumentClient: { from: () => ({ send: jest.fn() }) }, BatchGetCommand: class {} }),
  { virtual: true }
);
const mockSqsSend = jest.fn(async () => ({}));
jest.mock(
  "@aws-sdk/client-sqs",
  () => ({ SQSClient: class { send = mockSqsSend; }, SendMessageCommand: class { constructor(public input: any) {} } }),
  { virtual: true }
);
jest.mock("../lambda/lib/accessControl.js", () => ({
  ...jest.requireActual("../lambda/lib/accessControl.js"),
  instructorHasCourseAccess: jest.fn(async () => true),
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const { normalizeEmail, normalizeEmailParams } = require("../lambda/lib/emails.js");
const { handler: studentHandler } = require("../lambda/lib/studentFunction.js");
const { handler: instructorHandler } = require("../lambda/lib/instructorFunction.js");
const { handler: adminHandler } = require("../lambda/adminFunction/adminFunction.js");
const { handler: sqsHandler } = require("../lambda/lib/sqsFunction.js");
/* eslint-enable @typescript-eslint/no-var-requires */

beforeEach(() => {
  mockCalls.length = 0;
  mockSqsSend.mockClear();
  (global as any).sqlConnection = mockSql;
  (global as any).sqlConnectionTableCreator = mockSql;
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

function event(method: string, resource: string, query: Record<string, string>, authorizerEmail: string, body?: unknown) {
  return {
    httpMethod: method,
    resource,
    queryStringParameters: query,
    requestContext: { authorizer: { email: authorizerEmail } },
    body: body === undefined ? null : JSON.stringify(body),
  } as any;
}

describe("emails.js", () => {
  it.each([
    [" Alice@UBC.ca ", "alice@ubc.ca"],
    ["bob@ubc.ca", "bob@ubc.ca"],
    [undefined, ""],
    [null, ""],
  ])("normalizeEmail(%j) is %j", (input, expected) => {
    expect(normalizeEmail(input)).toBe(expected);
  });

  it("lower-cases every *email query parameter and nothing else", () => {
    const e = {
      queryStringParameters: {
        email: "A@UBC.ca",
        student_email: "S@UBC.ca",
        instructor_email: " I@UBC.ca",
        course_name: "BIOL 112",
      },
    };
    normalizeEmailParams(e);
    expect(e.queryStringParameters).toEqual({
      email: "a@ubc.ca",
      student_email: "s@ubc.ca",
      instructor_email: "i@ubc.ca",
      course_name: "BIOL 112",
    });
    expect(() => normalizeEmailParams({})).not.toThrow();
  });
});

describe("request Lambdas compare and query emails in lower case", () => {
  it("student: a query email that differs only in case passes the identity guard and is queried lower-case", async () => {
    const res = await studentHandler(
      event("GET", "/student/course", { email: "Alice@UBC.ca" }, "Alice@UBC.ca")
    );

    expect(res.statusCode).not.toBe(401);
    expect(mockCalls[0].values).toEqual(["alice@ubc.ca"]);
  });

  it("student: a different person's email is still refused", async () => {
    const res = await studentHandler(
      event("GET", "/student/course", { email: "mallory@ubc.ca" }, "alice@ubc.ca")
    );
    expect(res.statusCode).toBe(401);
    expect(mockCalls).toEqual([]);
  });

  it("instructor: the student email an instructor passes is queried lower-case", async () => {
    await instructorHandler(
      event(
        "GET",
        "/instructor/view_student_messages",
        { course_id: "course-1", student_email: "Student@UBC.ca", email: "Prof@UBC.ca" },
        "prof@ubc.ca"
      )
    );
    const lookup = mockCalls.find((c) => c.text.includes('FROM "Users"') && c.text.includes("user_email ="));
    expect(lookup?.values).toEqual(["student@ubc.ca"]);
  });

  it("admin: an instructor email typed in mixed case is stored lower-case", async () => {
    await adminHandler(event("POST", "/admin/elevate_instructor", { email: "New.Prof@UBC.ca" }, "admin@ubc.ca"));
    expect(mockCalls[0].values).toEqual(["new.prof@ubc.ca"]);
  });

  it("chat-log export: a body email that differs only in case is the caller's", async () => {
    process.env.SQS_QUEUE_URL = "https://sqs.local/queue";
    const res = await sqsHandler(
      event("POST", "/instructor/course_messages", {}, "prof@ubc.ca", {
        instructor_email: "Prof@UBC.ca",
        course_id: "course-1",
        request_id: "r-1",
      })
    );
    expect(res.statusCode).toBe(200);
    const queued = JSON.parse((mockSqsSend.mock.calls[0] as any)[0].input.MessageBody);
    expect(queued.instructor_email).toBe("prof@ubc.ca");
  });
});
