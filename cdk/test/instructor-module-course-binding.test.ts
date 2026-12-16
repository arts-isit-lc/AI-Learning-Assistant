/**
 * Handler tests: concept and module ids are tied to the course that was checked.
 *
 * These routes check the caller teaches a course (central guard or inline),
 * then also take a concept_id or module_id. Before this fix the second id was
 * never tied to the checked course, so an instructor who knew another course's
 * concept id could add a module (with their own tutor prompt) to that course,
 * and a module id in validate_prompt's body could overwrite another module's
 * cached validation report.
 *
 * Deterministic: the `postgres` tagged template is mocked; results are queued
 * in the order the handler queries.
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
const mockValidatePrompt = jest.fn(async () => ({ has_conflicts: false, conflicts: [] }));

jest.mock("../lambda/lib/lib.js", () => ({
  initializeConnection: jest.fn(async () => {
    (global as any).sqlConnection = mockSql;
  }),
}));
jest.mock("../lambda/lib/validatePrompt.js", () => ({
  validatePrompt: (...args: any[]) => (mockValidatePrompt as any)(...args),
}));
jest.mock("../lambda/lib/generateTopics.js", () => ({
  generateModuleTopics: jest.fn(async () => ({ statusCode: 200, body: { topics: [] } })),
}));
jest.mock(
  "@aws-sdk/client-s3",
  () => ({ S3Client: class {}, ListObjectsV2Command: class {}, DeleteObjectsCommand: class {} }),
  { virtual: true }
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require("../lambda/lib/instructorFunction.js");

const EMAIL = "prof@ubc.ca";
const COURSE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER_CONCEPT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const MODULE = "11111111-1111-4111-8111-111111111111";
const ACCESS_OK = [{ "?column?": 1 }];

function event(method: string, resource: string, query: Record<string, string>, body: any = {}) {
  return {
    httpMethod: method,
    resource,
    queryStringParameters: query,
    body: JSON.stringify(body),
    requestContext: { authorizer: { email: EMAIL } },
  } as any;
}

const writes = () =>
  mockSql.calls.filter((c) => /INSERT INTO|UPDATE "|DELETE FROM/.test(c));

beforeEach(() => {
  mockSql.reset();
  mockValidatePrompt.mockClear();
  (global as any).sqlConnection = mockSql;
});

describe("POST /instructor/create_module", () => {
  const create = () =>
    handler(
      event("POST", "/instructor/create_module", {
        course_id: COURSE,
        concept_id: OTHER_CONCEPT,
        module_name: "M",
        module_number: "1",
        instructor_email: EMAIL,
      })
    );

  it("refuses a concept from another course and writes nothing", async () => {
    mockSql.queueResult(ACCESS_OK).queueResult([]); // guard OK, concept not in course

    const res = await create();

    expect(res.statusCode).toBe(403);
    expect(mockSql.calls[1]).toContain('FROM "Course_Concepts"');
    expect(writes()).toHaveLength(0);
  });

  it("creates the module when the concept is in the course", async () => {
    mockSql
      .queueResult(ACCESS_OK) // guard
      .queueResult(ACCESS_OK) // concept in course
      .queueResult([]) // no duplicate name
      .queueResult([{ module_id: MODULE }]); // INSERT ... RETURNING

    const res = await create();

    expect(res.statusCode).toBe(201);
  });
});

describe("PUT /instructor/edit_module", () => {
  const edit = () =>
    handler(
      event(
        "PUT",
        "/instructor/edit_module",
        { module_id: MODULE, instructor_email: EMAIL, concept_id: OTHER_CONCEPT },
        { module_name: "M", module_prompt: "p" }
      )
    );

  it("refuses moving a module to another course's concept", async () => {
    mockSql.queueResult([{ is_draft: false, has_access: true }]).queueResult([]);

    const res = await edit();

    expect(res.statusCode).toBe(403);
    expect(mockSql.calls[1]).toContain("target.concept_id");
    expect(writes()).toHaveLength(0);
  });

  it("refuses a draft module (no course to tie the concept to)", async () => {
    mockSql.queueResult([{ is_draft: true, has_access: false }]).queueResult([]);

    const res = await edit();

    expect(res.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  it("saves when the concept is in the module's course", async () => {
    mockSql
      .queueResult([{ is_draft: false, has_access: true }])
      .queueResult(ACCESS_OK) // same course
      .queueResult([]); // no duplicate name

    const res = await edit();

    expect(res.statusCode).toBe(200);
    expect(writes().some((c) => c.includes('UPDATE "Course_Modules"'))).toBe(true);
  });
});

describe("POST /instructor/finalize_module", () => {
  const finalize = () =>
    handler(
      event("POST", "/instructor/finalize_module", {
        module_id: MODULE,
        course_id: COURSE,
        concept_id: OTHER_CONCEPT,
        module_name: "M",
        module_number: "1",
      })
    );

  it("refuses a concept from another course and leaves the draft alone", async () => {
    mockSql
      .queueResult(ACCESS_OK) // inline course check
      .queueResult([{ module_id: MODULE, status: "draft" }])
      .queueResult([]); // concept not in course

    const res = await finalize();

    expect(res.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  it("finalizes when the concept is in the course", async () => {
    mockSql
      .queueResult(ACCESS_OK)
      .queueResult([{ module_id: MODULE, status: "draft" }])
      .queueResult(ACCESS_OK) // concept in course
      .queueResult([]) // no duplicate name
      .queueResult([]) // no files still processing
      .queueResult([{ module_id: MODULE, status: "active" }]); // UPDATE ... RETURNING

    const res = await finalize();

    expect(res.statusCode).toBe(200);
  });
});

describe("POST /instructor/cleanup_module", () => {
  const cleanup = () =>
    handler(event("POST", "/instructor/cleanup_module", { module_id: MODULE, course_id: COURSE }));

  it("refuses a module that belongs to another course", async () => {
    mockSql
      .queueResult(ACCESS_OK)
      .queueResult([{ module_id: MODULE, status: "deleting", concept_id: OTHER_CONCEPT, in_course: false }]);

    const res = await cleanup();

    expect(res.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  it("still cleans up a draft (no course link yet)", async () => {
    mockSql
      .queueResult(ACCESS_OK)
      .queueResult([{ module_id: MODULE, status: "draft", concept_id: null, in_course: null }]);

    const res = await cleanup();

    expect(res.statusCode).toBe(200);
    expect(writes().some((c) => c.includes("SET status = 'deleting'"))).toBe(true);
  });
});

describe("POST /instructor/validate_prompt (module scope)", () => {
  const validate = (moduleId: string) =>
    handler(
      event(
        "POST",
        "/instructor/validate_prompt",
        { course_id: COURSE, instructor_email: EMAIL },
        { prompt: "p", scope: "module", module_id: moduleId }
      )
    );

  it("refuses a module from another course before validating", async () => {
    mockSql.queueResult(ACCESS_OK).queueResult([{ is_draft: false, in_course: false }]);

    const res = await validate(MODULE);

    expect(res.statusCode).toBe(403);
    expect(mockValidatePrompt).not.toHaveBeenCalled();
  });

  it("refuses a module that doesn't exist", async () => {
    mockSql.queueResult(ACCESS_OK).queueResult([]);

    const res = await validate(MODULE);

    expect(res.statusCode).toBe(403);
    expect(mockValidatePrompt).not.toHaveBeenCalled();
  });

  it("rejects a module_id that isn't a UUID before querying it", async () => {
    mockSql.queueResult(ACCESS_OK);

    const res = await validate("x'); DROP TABLE x;--");

    expect(res.statusCode).toBe(400);
    expect(mockSql.calls).toHaveLength(1); // guard only
    expect(mockValidatePrompt).not.toHaveBeenCalled();
  });

  it.each([
    ["in the course", { is_draft: false, in_course: true }],
    ["a draft", { is_draft: true, in_course: null }],
  ])("validates a module %s", async (_label, row) => {
    mockSql.queueResult(ACCESS_OK).queueResult([row]);

    const res = await validate(MODULE);

    expect(res.statusCode).toBe(200);
    expect(mockValidatePrompt).toHaveBeenCalledTimes(1);
  });
});
