/**
 * Handler tests for POST /student/update_module_score.
 *
 * The browser relays the chatbot's llm_verdict to this route after each turn,
 * so the verdict can't be trusted: a student could send llm_verdict=true for any
 * module in their course and mark it complete. Completion is now accepted only
 * if the chatbot recorded it (module_complete = true in the SessionState of one
 * of the caller's own sessions for that module). Scores only go up.
 *
 * Deterministic: the `postgres` tagged template and the DynamoDB document client
 * are mocked.
 */
export {};

const TABLE = "test-session-state-table";

type FakeSql = {
  (strings: TemplateStringsArray, ...values: any[]): Promise<any[]>;
  queueResult: (rows: any[]) => FakeSql;
  calls: string[];
  values: any[][];
  reset: () => void;
};

function makeFakeSql(): FakeSql {
  const queue: any[][] = [];
  const calls: string[] = [];
  const values: any[][] = [];
  const fn = ((strings: TemplateStringsArray, ...vals: any[]) => {
    calls.push(strings.join("?"));
    values.push(vals);
    return Promise.resolve(queue.length ? (queue.shift() as any[]) : []);
  }) as FakeSql;
  fn.queueResult = (rows: any[]) => {
    queue.push(rows);
    return fn;
  };
  fn.calls = calls;
  fn.values = values;
  fn.reset = () => {
    queue.length = 0;
    calls.length = 0;
    values.length = 0;
  };
  return fn;
}

const mockSql = makeFakeSql();

const mockDdb = {
  calls: [] as any[],
  responses: [] as any[],
  error: null as any,
  reset() {
    this.calls = [];
    this.responses = [];
    this.error = null;
  },
  send(cmd: any) {
    if (this.error) return Promise.reject(this.error);
    this.calls.push(cmd.input);
    return Promise.resolve(this.responses.length ? this.responses.shift() : { Responses: {} });
  },
};

jest.mock("../lambda/lib/lib.js", () => ({
  initializeConnection: jest.fn(async () => {
    (global as any).sqlConnection = mockSql;
  }),
}));

// The Active-course guard (security review M1) is covered in
// student-inactive-course.test.ts; allowed here.
jest.mock("../lambda/lib/accessControl.js", () => ({
  ...jest.requireActual("../lambda/lib/accessControl.js"),
  studentCanUseCourse: jest.fn(async () => true),
}));

jest.mock(
  "@aws-sdk/client-s3",
  () => ({ S3Client: class {}, GetObjectCommand: class {} }),
  { virtual: true }
);
jest.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: jest.fn() }), {
  virtual: true,
});
jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }), {
  virtual: true,
});
jest.mock(
  "@aws-sdk/lib-dynamodb",
  () => ({
    DynamoDBDocumentClient: { from: () => ({ send: (cmd: any) => mockDdb.send(cmd) }) },
    BatchGetCommand: class {
      input: any;
      constructor(input: any) {
        this.input = input;
      }
    },
  }),
  { virtual: true }
);

process.env.SESSION_STATE_TABLE = TABLE;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require("../lambda/lib/studentFunction.js");

function makeEvent(verdict: string | undefined, email = "student@ubc.ca") {
  const qs: Record<string, string> = {
    module_id: "m1",
    student_email: email,
    course_id: "c1",
  };
  if (verdict !== undefined) qs.llm_verdict = verdict;
  return {
    httpMethod: "POST",
    resource: "/student/update_module_score",
    queryStringParameters: qs,
    requestContext: { authorizer: { email: "student@ubc.ca" } },
  } as any;
}

const UPDATE = 'UPDATE "Student_Modules"';
const updates = () => mockSql.calls.filter((c) => c.includes(UPDATE));

describe("studentFunction — POST /student/update_module_score", () => {
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    mockSql.reset();
    mockDdb.reset();
    (global as any).sqlConnection = mockSql;
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("raises the score when the chatbot recorded completion in one of the caller's sessions", async () => {
    mockSql
      .queueResult([{ user_id: "u1" }])
      .queueResult([{ student_module_id: "sm1", module_score: 0 }])
      .queueResult([{ session_id: "s2" }, { session_id: "s1" }]);
    mockDdb.responses.push({
      Responses: {
        [TABLE]: [
          { session_id: "s1", module_complete: false },
          { session_id: "s2", module_complete: true },
        ],
      },
    });

    const res = await handler(makeEvent("true"));

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).message).toBe("Module score updated successfully.");
    expect(updates()).toHaveLength(1);
    // Only the caller's own sessions (scoped by their student_module_id) are read,
    // and only the two attributes needed.
    expect(mockSql.values[2][0]).toBe("sm1");
    const req = mockDdb.calls[0].RequestItems[TABLE];
    expect(req.Keys).toEqual([{ session_id: "s2" }, { session_id: "s1" }]);
    expect(Object.values(req.ExpressionAttributeNames).sort()).toEqual(["module_complete", "session_id"]);
  });

  it("refuses a completion claim the chatbot never recorded", async () => {
    mockSql
      .queueResult([{ user_id: "u1" }])
      .queueResult([{ student_module_id: "sm1", module_score: 0 }])
      .queueResult([{ session_id: "s1" }]);
    mockDdb.responses.push({ Responses: { [TABLE]: [{ session_id: "s1", module_complete: false }] } });

    const res = await handler(makeEvent("true"));

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).message).toMatch(/not recorded/);
    expect(updates()).toHaveLength(0);
  });

  it("refuses a claim when the caller has no sessions for the module", async () => {
    mockSql
      .queueResult([{ user_id: "u1" }])
      .queueResult([{ student_module_id: "sm1", module_score: 0 }])
      .queueResult([]);

    const res = await handler(makeEvent("true"));

    expect(res.statusCode).toBe(200);
    expect(updates()).toHaveLength(0);
    expect(mockDdb.calls).toHaveLength(0);
  });

  it("makes no change and skips DynamoDB when the turn did not claim completion", async () => {
    mockSql
      .queueResult([{ user_id: "u1" }])
      .queueResult([{ student_module_id: "sm1", module_score: 0 }]);

    const res = await handler(makeEvent("false"));

    expect(res.statusCode).toBe(200);
    expect(updates()).toHaveLength(0);
    expect(mockDdb.calls).toHaveLength(0);
  });

  it("never lowers a completed module, and skips DynamoDB", async () => {
    mockSql
      .queueResult([{ user_id: "u1" }])
      .queueResult([{ student_module_id: "sm1", module_score: 100 }]);

    const res = await handler(makeEvent("false"));

    expect(res.statusCode).toBe(200);
    expect(updates()).toHaveLength(0);
    expect(mockDdb.calls).toHaveLength(0);
  });

  it("returns 503 and changes nothing when session state can't be read", async () => {
    mockSql
      .queueResult([{ user_id: "u1" }])
      .queueResult([{ student_module_id: "sm1", module_score: 0 }])
      .queueResult([{ session_id: "s1" }]);
    mockDdb.error = new Error("throttled");

    const res = await handler(makeEvent("true"));

    expect(res.statusCode).toBe(503);
    expect(updates()).toHaveLength(0);
  });

  it("404s when the caller has no student module in that course", async () => {
    mockSql.queueResult([{ user_id: "u1" }]).queueResult([]);

    const res = await handler(makeEvent("true"));

    expect(res.statusCode).toBe(404);
    expect(updates()).toHaveLength(0);
  });

  it("rejects a student_email that is not the caller's", async () => {
    const res = await handler(makeEvent("true", "someone-else@ubc.ca"));

    expect(res.statusCode).toBe(401);
    expect(mockSql.calls).toHaveLength(0);
  });
});
