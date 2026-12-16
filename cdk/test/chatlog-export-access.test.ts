/**
 * Handler tests for POST /instructor/course_messages (sqsFunction): queuing a
 * chat-log export requires teaching the course.
 *
 * The export holds every student message in a course. The instructor authorizer
 * only proves "is an instructor", so before this check any instructor could
 * export another course's chat history by naming its course_id (and their own
 * email, then download it from fetch_chatlogs). The handler now:
 *   - takes the instructor identity from the authorizer, never the body,
 *   - refuses a body instructor_email that isn't the caller's,
 *   - requires an active instructor enrolment (shared accessControl rule).
 *
 * Deterministic: the `postgres` tagged template and the SQS client are mocked.
 */
export {};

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
const mockSqsSend = jest.fn(async (_cmd: any) => ({}));

jest.mock("../lambda/lib/lib.js", () => ({
  initializeConnection: jest.fn(async () => {
    (global as any).sqlConnection = mockSql;
  }),
}));

// The SQS SDK comes from the Lambda Node runtime, not cdk/node_modules.
jest.mock(
  "@aws-sdk/client-sqs",
  () => ({
    SQSClient: class {
      send(cmd: any) {
        return mockSqsSend(cmd);
      }
    },
    SendMessageCommand: class {
      input: any;
      constructor(input: any) {
        this.input = input;
      }
    },
  }),
  { virtual: true }
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require("../lambda/lib/sqsFunction.js");

const COURSE = "11111111-1111-4111-8111-111111111111";

function event(body: Record<string, any>, callerEmail: string | null = "prof@ubc.ca") {
  return {
    body: JSON.stringify(body),
    requestContext: callerEmail ? { authorizer: { email: callerEmail } } : { authorizer: {} },
  };
}

beforeEach(() => {
  mockSql.reset();
  mockSqsSend.mockClear();
  process.env.SQS_QUEUE_URL = "https://sqs.example/queue.fifo";
});

it("queues the export under the caller's email when they teach the course", async () => {
  mockSql.queueResult([{ "?column?": 1 }]); // access check: enrolled
  mockSql.queueResult([]); // notification insert

  const resp = await handler(
    event({ instructor_email: "prof@ubc.ca", course_id: COURSE, request_id: "r1" })
  );

  expect(resp.statusCode).toBe(200);
  // Access check ran first, with the caller's email and the requested course.
  expect(mockSql.calls[0]).toContain("enrolment_type = 'instructor'");
  expect(mockSql.calls[0]).toContain("access_enabled IS NOT FALSE");
  expect(mockSql.values[0]).toEqual(["prof@ubc.ca", COURSE]);
  // The notification row and the queued job both carry the caller's email.
  expect(mockSql.values[1]).toEqual([COURSE, "prof@ubc.ca", "r1"]);
  const sent = JSON.parse(mockSqsSend.mock.calls[0][0].input.MessageBody);
  expect(sent).toEqual({ instructor_email: "prof@ubc.ca", course_id: COURSE, request_id: "r1" });
});

it("uses the caller's email when the body omits instructor_email", async () => {
  mockSql.queueResult([{ "?column?": 1 }]);
  mockSql.queueResult([]);

  const resp = await handler(event({ course_id: COURSE, request_id: "r1" }));

  expect(resp.statusCode).toBe(200);
  const sent = JSON.parse(mockSqsSend.mock.calls[0][0].input.MessageBody);
  expect(sent.instructor_email).toBe("prof@ubc.ca");
});

it("refuses a body instructor_email that is not the caller's", async () => {
  const resp = await handler(
    event({ instructor_email: "other@ubc.ca", course_id: COURSE, request_id: "r1" })
  );

  expect(resp.statusCode).toBe(403);
  expect(mockSql.calls).toHaveLength(0);
  expect(mockSqsSend).not.toHaveBeenCalled();
});

it("refuses a caller who does not teach the course (or whose access was turned off)", async () => {
  mockSql.queueResult([]); // access check: no active instructor enrolment

  const resp = await handler(
    event({ instructor_email: "prof@ubc.ca", course_id: COURSE, request_id: "r1" })
  );

  expect(resp.statusCode).toBe(403);
  expect(mockSql.calls).toHaveLength(1); // only the access check
  expect(mockSqsSend).not.toHaveBeenCalled();
});

it("refuses a request without an authorizer identity", async () => {
  const resp = await handler(event({ course_id: COURSE, request_id: "r1" }, null));

  expect(resp.statusCode).toBe(401);
  expect(mockSql.calls).toHaveLength(0);
  expect(mockSqsSend).not.toHaveBeenCalled();
});

it("returns 400 when course_id or request_id is missing", async () => {
  const resp = await handler(event({ instructor_email: "prof@ubc.ca" }));
  expect(resp.statusCode).toBe(400);
  expect(mockSqsSend).not.toHaveBeenCalled();
});
