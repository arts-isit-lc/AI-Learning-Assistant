/**
 * Handler tests for PUT /instructor/module_file_references: a module may only
 * reference files from its own course.
 *
 * The chatbot retrieves from a module's referenced files, so a file id from
 * another course would expose that course's material to this course's students.
 * The central guard checks the caller teaches the module's course; this route
 * now also checks every referenced file belongs to a module in that same course
 * before it changes anything.
 *
 * Deterministic: the `postgres` tagged template is mocked.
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

jest.mock("../lambda/lib/lib.js", () => ({
  initializeConnection: jest.fn(async () => {
    (global as any).sqlConnection = mockSql;
  }),
}));
jest.mock("../lambda/lib/validatePrompt.js", () => ({ validatePrompt: jest.fn() }));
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

const MODULE = "11111111-1111-4111-8111-111111111111";
const F1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const F2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MODULE_ACCESS_OK = [{ is_draft: false, has_access: true }];

function event(body: any) {
  return {
    httpMethod: "PUT",
    resource: "/instructor/module_file_references",
    queryStringParameters: { module_id: MODULE },
    body: JSON.stringify(body),
    requestContext: { authorizer: { email: "prof@ubc.ca" } },
  } as any;
}

const writes = () =>
  mockSql.calls.filter((c) => c.includes('DELETE FROM "Module_File_References"') || c.includes("INSERT INTO"));

describe("PUT /instructor/module_file_references", () => {
  beforeEach(() => {
    mockSql.reset();
    (global as any).sqlConnection = mockSql;
  });

  it("saves references when every file is in the module's course (deduplicated)", async () => {
    mockSql.queueResult(MODULE_ACCESS_OK).queueResult([{ file_id: F1 }, { file_id: F2 }]);

    const res = await handler(event({ referenced_file_ids: [F1, F2, F1] }));

    expect(res.statusCode).toBe(200);
    // Validation query: same-course join, ids as a uuid[] parameter, source module.
    expect(mockSql.calls[1]).toContain("ANY(");
    expect(mockSql.calls[1]).toContain("::uuid[]");
    expect(mockSql.calls[1]).toContain("src.module_id");
    expect(mockSql.values[1]).toEqual([[F1, F2], MODULE]);
    // Old references replaced, one insert per distinct file.
    expect(writes()).toHaveLength(3);
  });

  it("refuses the whole update if any file belongs to another course", async () => {
    mockSql.queueResult(MODULE_ACCESS_OK).queueResult([{ file_id: F1 }]); // F2 not in this course

    const res = await handler(event({ referenced_file_ids: [F1, F2] }));

    expect(res.statusCode).toBe(403);
    expect(writes()).toHaveLength(0); // existing references untouched
  });

  it("refuses references for a draft module (no course yet)", async () => {
    // A draft passes the module guard, but the same-course subquery finds no
    // course, so no file matches.
    mockSql.queueResult([{ is_draft: true, has_access: false }]).queueResult([]);

    const res = await handler(event({ referenced_file_ids: [F1] }));

    expect(res.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  it("clears references without a validation query when the list is empty", async () => {
    mockSql.queueResult(MODULE_ACCESS_OK);

    const res = await handler(event({ referenced_file_ids: [] }));

    expect(res.statusCode).toBe(200);
    expect(mockSql.calls).toHaveLength(2); // module guard + DELETE
    expect(mockSql.calls[1]).toContain('DELETE FROM "Module_File_References"');
  });

  it("rejects ids that aren't UUIDs before querying", async () => {
    mockSql.queueResult(MODULE_ACCESS_OK);

    const res = await handler(event({ referenced_file_ids: [F1, "x'); DROP TABLE x;--"] }));

    expect(res.statusCode).toBe(400);
    expect(mockSql.calls).toHaveLength(1); // only the module guard
  });

  it("rejects a non-array referenced_file_ids", async () => {
    mockSql.queueResult(MODULE_ACCESS_OK);

    const res = await handler(event({ referenced_file_ids: F1 }));

    expect(res.statusCode).toBe(400);
    expect(writes()).toHaveLength(0);
  });

  it("is still refused by the central guard for a module the caller doesn't teach", async () => {
    mockSql.queueResult([{ is_draft: false, has_access: false }]);

    const res = await handler(event({ referenced_file_ids: [F1] }));

    expect(res.statusCode).toBe(403);
    expect(mockSql.calls).toHaveLength(1);
  });
});
