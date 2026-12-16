/**
 * Handler tests for DELETE /student/delete_session: only the session's owner
 * can delete it.
 *
 * The route used to delete by session_id after checking only that the email
 * query parameter matched the caller, so any signed-in user who knew another
 * student's session_id could delete that session. It now runs the same
 * ownership check as get_messages and update_session_name, before any write.
 *
 * Deterministic: the `postgres` tagged template and accessControl are mocked.
 */
export {};

type FakeSql = {
  (strings: TemplateStringsArray, ...values: any[]): Promise<any[]>;
  queueResult: (rows: any[]) => FakeSql;
  calls: string[];
  reset: () => void;
};

function makeFakeSql(): FakeSql {
  const queue: any[][] = [];
  const calls: string[] = [];
  const fn = ((strings: TemplateStringsArray) => {
    calls.push(strings.join("?"));
    return Promise.resolve(queue.length ? (queue.shift() as any[]) : []);
  }) as FakeSql;
  fn.queueResult = (rows: any[]) => {
    queue.push(rows);
    return fn;
  };
  fn.calls = calls;
  fn.reset = () => {
    queue.length = 0;
    calls.length = 0;
  };
  return fn;
}

const mockSql = makeFakeSql();

jest.mock("../lambda/lib/lib.js", () => ({
  initializeConnection: jest.fn(async () => {
    (global as any).sqlConnection = mockSql;
  }),
}));
jest.mock("../lambda/lib/accessControl.js", () => ({
  verifyStudentAccess: jest.fn(),
  verifyStudentOwnsSession: jest.fn(),
  // The Active-course guard (security review M1); allowed here.
  studentCanUseCourse: jest.fn(async () => true),
}));
jest.mock(
  "@aws-sdk/client-s3",
  () => ({ S3Client: class {}, GetObjectCommand: class {} }),
  { virtual: true }
);
jest.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: jest.fn() }), { virtual: true });
jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock(
  "@aws-sdk/lib-dynamodb",
  () => ({ DynamoDBDocumentClient: { from: () => ({ send: jest.fn() }) }, BatchGetCommand: class {} }),
  { virtual: true }
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { verifyStudentOwnsSession } = require("../lambda/lib/accessControl.js");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require("../lambda/lib/studentFunction.js");

function event() {
  return {
    httpMethod: "DELETE",
    resource: "/student/delete_session",
    queryStringParameters: {
      session_id: "victim-session",
      email: "attacker@ubc.ca",
      course_id: "c1",
      module_id: "m1",
    },
    requestContext: { authorizer: { email: "attacker@ubc.ca" } },
  } as any;
}

const writes = () =>
  mockSql.calls.filter((c) => c.includes('DELETE FROM "Sessions"') || c.includes('UPDATE "Student_Modules"'));

describe("DELETE /student/delete_session", () => {
  beforeEach(() => {
    mockSql.reset();
    (global as any).sqlConnection = mockSql;
    (verifyStudentOwnsSession as jest.Mock).mockReset();
  });

  it("refuses a session the caller doesn't own, before any write", async () => {
    (verifyStudentOwnsSession as jest.Mock).mockResolvedValue(false);

    const res = await handler(event());

    expect(res.statusCode).toBe(403);
    expect(verifyStudentOwnsSession).toHaveBeenCalledWith(mockSql, "attacker@ubc.ca", "victim-session");
    expect(mockSql.calls).toHaveLength(0);
  });

  it("deletes the caller's own session", async () => {
    (verifyStudentOwnsSession as jest.Mock).mockResolvedValue(true);
    mockSql
      .queueResult([{ user_id: "u1" }]) // user
      .queueResult([]) // last_accessed update
      .queueResult([{ session_id: "victim-session" }]) // delete
      .queueResult([{ enrolment_id: "e1" }]) // enrolment
      .queueResult([]); // engagement log

    const res = await handler(event());

    expect(res.statusCode).toBe(200);
    expect(writes()).toHaveLength(2);
  });
});
