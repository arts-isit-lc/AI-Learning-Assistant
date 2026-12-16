/**
 * Unit tests for the student Lambda access-control helpers (H2/H3 IDOR guards).
 *
 * accessControl.js is dependency-free (each helper takes the `sqlConn` tagged
 * template as an argument), so it imports cleanly here without the AWS SDK /
 * postgres runtime deps and needs no Docker.
 */

// Module scope: without an import/export this file is a global script whose
// mockSql collides with student-course.test.ts when ts-jest compiles both in
// one worker.
export {};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  verifyStudentAccess,
  verifyStudentOwnsSession,
  studentCanUseCourse,
} = require("../lambda/lib/accessControl.js");

/** Build a mock `postgres` tagged-template that returns `rows` and records the
 * interpolated values of each call (so we can assert query scoping). */
function mockSql(rows: any[], record?: { values: any[][] }) {
  return (_strings: TemplateStringsArray, ...values: any[]) => {
    if (record) record.values.push(values);
    return Promise.resolve(rows);
  };
}

describe("verifyStudentOwnsSession (H2)", () => {
  it("returns true when the ownership chain resolves a row", async () => {
    const owns = await verifyStudentOwnsSession(mockSql([{ "?column?": 1 }]), "a@b.com", "sess-1");
    expect(owns).toBe(true);
  });

  it("returns false when no row matches (caller is not the owner)", async () => {
    const owns = await verifyStudentOwnsSession(mockSql([]), "attacker@b.com", "sess-1");
    expect(owns).toBe(false);
  });

  it("scopes the lookup by BOTH session_id and caller email", async () => {
    const rec = { values: [] as any[][] };
    await verifyStudentOwnsSession(mockSql([], rec), "a@b.com", "sess-1");
    // SQL interpolates session_id first, then email.
    expect(rec.values[0]).toEqual(["sess-1", "a@b.com"]);
  });
});

describe("verifyStudentAccess (H3 / files / file_url)", () => {
  it("returns the enrolment_id when the student is enrolled", async () => {
    const id = await verifyStudentAccess(mockSql([{ enrolment_id: "enr-9" }]), "a@b.com", "course-1", "mod-1");
    expect(id).toBe("enr-9");
  });

  it("returns null when the student is not enrolled", async () => {
    const id = await verifyStudentAccess(mockSql([]), "a@b.com", "course-1", "mod-1");
    expect(id).toBeNull();
  });

  it("scopes the lookup by email, module_id, and course_id together", async () => {
    const rec = { values: [] as any[][] };
    await verifyStudentAccess(mockSql([], rec), "a@b.com", "course-1", "mod-1");
    // SQL interpolates email, then module_id, then course_id.
    expect(rec.values[0]).toEqual(["a@b.com", "mod-1", "course-1"]);
  });
});

// Security review M1: an Inactive course cuts its students off. Every student
// check requires an Active course, unless the caller's enrolment is an
// instructor's (preview) whose access an admin hasn't switched off.
describe("Inactive courses (M1)", () => {
  const ACTIVE_OR_INSTRUCTOR =
    "(c.course_student_access = TRUE OR (e.enrolment_type = 'instructor' AND e.access_enabled IS NOT FALSE))";

  function sqlTextOf(fn: (sql: any) => Promise<unknown>): Promise<string> {
    let text = "";
    const sql = (strings: TemplateStringsArray) => {
      text = strings.join("?").replace(/\s+/g, " ");
      return Promise.resolve([]);
    };
    return fn(sql).then(() => text);
  }

  it.each([
    ["verifyStudentAccess", (sql: any) => verifyStudentAccess(sql, "a@b.com", "c1", "m1")],
    ["verifyStudentOwnsSession", (sql: any) => verifyStudentOwnsSession(sql, "a@b.com", "s1")],
    ["studentCanUseCourse", (sql: any) => studentCanUseCourse(sql, "a@b.com", "c1")],
  ])("%s requires an Active course or an instructor enrolment", async (_name, call) => {
    const text = await sqlTextOf(call);
    expect(text).toContain('JOIN "Courses" c ON c.course_id = e.course_id');
    expect(text).toContain(ACTIVE_OR_INSTRUCTOR);
  });

  it("studentCanUseCourse scopes by caller email and course, and reports the result", async () => {
    const rec = { values: [] as any[][] };
    expect(await studentCanUseCourse(mockSql([{ "?column?": 1 }], rec), "a@b.com", "c1")).toBe(true);
    expect(rec.values[0]).toEqual(["a@b.com", "c1"]);
    expect(await studentCanUseCourse(mockSql([]), "a@b.com", "c1")).toBe(false);
  });
});
