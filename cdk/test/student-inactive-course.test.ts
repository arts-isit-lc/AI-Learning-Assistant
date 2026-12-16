/**
 * Security review M1: setting a course Inactive cuts its students off.
 *
 * Before, course_student_access only hid the course from the student's list and
 * blocked new enrolments; an enrolled student who knew the ids could still open
 * modules, start sessions, list files and record progress. Every course-scoped
 * student route now runs studentCanUseCourse first and answers 403, before any
 * other query, when the course isn't usable.
 */
export {};

const mockQueries: string[] = [];
const mockSql = (strings: TemplateStringsArray) => {
  mockQueries.push(strings.join("?"));
  return Promise.resolve([]);
};

const mockCanUse = jest.fn();

jest.mock("../lambda/lib/lib.js", () => ({
  initializeConnection: jest.fn(async () => {
    (global as any).sqlConnection = mockSql;
  }),
}));
jest.mock("../lambda/lib/accessControl.js", () => ({
  verifyStudentAccess: jest.fn(async () => "enrolment-1"),
  verifyStudentOwnsSession: jest.fn(async () => true),
  studentCanUseCourse: (...args: unknown[]) => mockCanUse(...args),
}));
jest.mock("@aws-sdk/client-s3", () => ({ S3Client: class {}, GetObjectCommand: class {} }), {
  virtual: true,
});
jest.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: jest.fn() }), { virtual: true });
jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock(
  "@aws-sdk/lib-dynamodb",
  () => ({ DynamoDBDocumentClient: { from: () => ({ send: jest.fn() }) }, BatchGetCommand: class {} }),
  { virtual: true }
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require("../lambda/lib/studentFunction.js");

const EMAIL = "student@ubc.ca";
const COURSE = "course-1";

function event(method: string, resource: string, extra: Record<string, string> = {}) {
  return {
    httpMethod: method,
    resource,
    queryStringParameters: { course_id: COURSE, module_id: "module-1", email: EMAIL, ...extra },
    requestContext: { authorizer: { email: EMAIL } },
  } as any;
}

const ROUTES: Array<[string, string, Record<string, string>]> = [
  ["GET", "/student/course_page", {}],
  ["GET", "/student/course_progress", {}],
  ["GET", "/student/module_progress", {}],
  ["GET", "/student/module", {}],
  ["POST", "/student/create_session", { session_name: "New chat" }],
  ["DELETE", "/student/delete_session", { session_id: "s1" }],
  ["POST", "/student/update_module_score", { student_email: EMAIL, llm_verdict: "true" }],
  ["GET", "/student/files", {}],
];

beforeEach(() => {
  mockQueries.length = 0;
  mockCanUse.mockReset();
  (global as any).sqlConnection = mockSql;
});

describe("course-scoped student routes refuse an Inactive course (M1)", () => {
  it.each(ROUTES)("%s %s answers 403 and runs no query", async (method, resource, extra) => {
    mockCanUse.mockResolvedValue(false);
    jest.spyOn(console, "log").mockImplementation(() => {});

    const res = await handler(event(method, resource, extra));

    expect(res.statusCode).toBe(403);
    expect(mockCanUse).toHaveBeenCalledWith(mockSql, EMAIL, COURSE);
    expect(mockQueries).toEqual([]);
  });

  it.each(ROUTES)("%s %s goes on to the route when the course is usable", async (method, resource, extra) => {
    mockCanUse.mockResolvedValue(true);
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});

    const res = await handler(event(method, resource, extra));

    expect(res.statusCode).not.toBe(403);
  });

  it("checks the authorizer's identity, never a query-string email", async () => {
    mockCanUse.mockResolvedValue(false);
    jest.spyOn(console, "log").mockImplementation(() => {});
    const e = event("GET", "/student/course_page");
    e.queryStringParameters.email = "someone-else@ubc.ca";

    const res = await handler(e);

    // The mismatched email is refused by the identity guard before the course check.
    expect(res.statusCode).toBe(401);
    expect(mockCanUse).not.toHaveBeenCalled();
  });
});
