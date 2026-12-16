/**
 * Handler unit tests for the two Cognito triggers that own "Users" row creation.
 *
 * Context: a Confirmed Cognito user could end up with NO "Users" row because the
 * only insert was a best-effort, error-swallowed client call (POST
 * /student/create_user) that fired solely on the confirm->auto-sign-in path.
 * Row creation now happens server-side:
 *   - addStudentOnSignUp (PostConfirmation): authoritative idempotent upsert.
 *   - adjustUserRoles   (PostAuthentication): self-heal net on next sign-in.
 *
 * These tests mock the `postgres` tagged template and the Cognito SDK so they are
 * deterministic: no DB, no AWS, no network.
 */

// Module scope: without an import/export this file is a global script whose
// FakeSql/mockSql collide with student-course.test.ts when ts-jest compiles
// both in one worker.
export {};

// ---------------------------------------------------------------------------
// Fake `sql` tagged template (same shape as student-session-start.test.ts)
// ---------------------------------------------------------------------------
type FakeSql = {
  (strings: TemplateStringsArray, ...values: any[]): Promise<any[]>;
  queueResult: (rows: any[]) => FakeSql;
  queueError: (err: Error) => FakeSql;
  calls: string[];
  values: any[][];
  reset: () => void;
};

function makeFakeSql(): FakeSql {
  const queue: any[] = [];
  const calls: string[] = [];
  const values: any[][] = [];
  const fn = ((strings: TemplateStringsArray, ...vals: any[]) => {
    calls.push(strings.join("?"));
    values.push(vals);
    const next = queue.length ? queue.shift() : [];
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(next as any[]);
  }) as FakeSql;
  fn.queueResult = (rows: any[]) => {
    queue.push(rows);
    return fn;
  };
  fn.queueError = (err: Error) => {
    queue.push(err);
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

// Cognito SDK is provided by the Lambda Node runtime, not cdk/node_modules — mock
// virtually. list-groups is distinguished from add/remove by the absence of a
// GroupName on the command input.
let mockGroups: string[] = [];
const mockCognitoSend = jest.fn(async (cmd: any) => {
  if (cmd && cmd.input && cmd.input.GroupName === undefined) {
    return { Groups: mockGroups.map((g) => ({ GroupName: g })) };
  }
  return {};
});

jest.mock(
  "@aws-sdk/client-cognito-identity-provider",
  () => ({
    CognitoIdentityProviderClient: class {
      send = mockCognitoSend;
    },
    AdminAddUserToGroupCommand: class {
      input: any;
      constructor(input: any) {
        this.input = input;
      }
    },
    AdminRemoveUserFromGroupCommand: class {
      input: any;
      constructor(input: any) {
        this.input = input;
      }
    },
    AdminListGroupsForUserCommand: class {
      input: any;
      constructor(input: any) {
        this.input = input;
      }
    },
  }),
  { virtual: true }
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler: postConfirmationHandler } = require("../lambda/lib/addStudentOnSignUp.js");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler: postAuthHandler } = require("../lambda/lib/adjustUserRoles.js");

function confirmationEvent(attrs: Record<string, string> = {}) {
  return {
    userName: "cognito-user-name",
    userPoolId: "ca-central-1_TEST",
    request: {
      userAttributes: {
        email: "nehasen@student.ubc.ca",
        // Cognito sends attribute values as strings; confirmed users are verified.
        email_verified: "true",
        ...attrs,
      },
    },
  } as any;
}

const INSERT_ROW = 'INSERT INTO "Users"';
const SELECT_ROLES = 'SELECT roles FROM "Users"';

beforeEach(() => {
  mockSql.reset();
  (global as any).sqlConnection = mockSql;
  mockGroups = [];
  mockCognitoSend.mockClear();
});

// ---------------------------------------------------------------------------
// PostConfirmation: addStudentOnSignUp
// ---------------------------------------------------------------------------
describe("addStudentOnSignUp (PostConfirmation) — authoritative row creation", () => {
  it("inserts a student row (idempotent) and assigns the student group for a new self-signup", async () => {
    mockSql.queueResult([]); // SELECT roles -> no existing row
    mockSql.queueResult([]); // INSERT

    const event = confirmationEvent({ given_name: "Neha", family_name: "Sen" });
    const res = await postConfirmationHandler(event);

    // returns the event so confirmation always succeeds
    expect(res).toBe(event);

    // SELECT then idempotent INSERT
    expect(mockSql.calls).toHaveLength(2);
    expect(mockSql.calls[0]).toContain(SELECT_ROLES);
    expect(mockSql.calls[1]).toContain(INSERT_ROW);
    expect(mockSql.calls[1]).toContain("ON CONFLICT (user_email) DO NOTHING");
    // values: user_email, username(=email), first, last, preferred(=first), role,
    // then the email again for the NOT EXISTS duplicate guard
    expect(mockSql.values[1]).toEqual([
      "nehasen@student.ubc.ca",
      "nehasen@student.ubc.ca",
      "Neha",
      "Sen",
      "Neha",
      "student",
      "nehasen@student.ubc.ca", // the case-insensitive duplicate guard (L9)
    ]);

    // Cognito group assignment to "student"
    const addCall = mockCognitoSend.mock.calls.find(
      ([c]) => c.input && c.input.GroupName !== undefined
    );
    expect(addCall).toBeDefined();
    expect(addCall![0].input.GroupName).toBe("student");
  });

  it("preserves an existing (admin-provisioned) instructor row and assigns the instructor group", async () => {
    mockSql.queueResult([{ roles: ["instructor"] }]); // existing row
    mockSql.queueResult([]); // INSERT (no-op via ON CONFLICT)

    const event = confirmationEvent({ given_name: "Ins", family_name: "Tructor" });
    await postConfirmationHandler(event);

    // The INSERT carries the instructor role but is guarded by ON CONFLICT so it
    // never clobbers the existing row.
    expect(mockSql.calls[1]).toContain("ON CONFLICT (user_email) DO NOTHING");
    expect(mockSql.values[1][5]).toBe("instructor");

    const addCall = mockCognitoSend.mock.calls.find(
      ([c]) => c.input && c.input.GroupName !== undefined
    );
    expect(addCall![0].input.GroupName).toBe("instructor");
  });

  // Security review L1: a stale row's "admin" role is never copied into Cognito.
  it.each([
    [["admin"], "student"],
    [["admin", "instructor"], "instructor"],
    [["techadmin"], "student"],
  ])("assigns only student or instructor for an existing row with roles %j", async (roles, expected) => {
    mockSql.queueResult([{ roles }]); // existing row
    mockSql.queueResult([]); // INSERT (no-op via ON CONFLICT)

    await postConfirmationHandler(confirmationEvent());

    const groups = mockCognitoSend.mock.calls
      .map(([c]) => c?.input?.GroupName)
      .filter(Boolean);
    expect(groups).toEqual([expected]);
  });

  it("leaves an existing account's groups alone when a password reset is confirmed", async () => {
    mockGroups = ["admin"];
    mockSql.queueResult([{ roles: ["admin"] }]);
    mockSql.queueResult([]);

    const event = { ...confirmationEvent(), triggerSource: "PostConfirmation_ConfirmForgotPassword" };
    const res = await postConfirmationHandler(event);

    expect(res).toBe(event);
    const added = mockCognitoSend.mock.calls.filter(([c]) => c?.input?.GroupName !== undefined);
    expect(added).toHaveLength(0);
  });

  it("still assigns a group on a password reset when the account has none", async () => {
    mockGroups = [];
    mockSql.queueResult([]);
    mockSql.queueResult([]);

    await postConfirmationHandler({
      ...confirmationEvent(),
      triggerSource: "PostConfirmation_ConfirmForgotPassword",
    });

    const added = mockCognitoSend.mock.calls.filter(([c]) => c?.input?.GroupName !== undefined);
    expect(added.map(([c]) => c.input.GroupName)).toEqual(["student"]);
  });

  // Security review L9: emails are stored and matched in lower case.
  it("stores and looks up the email in lower case, and never adds a second row in another case", async () => {
    mockSql.queueResult([]); // SELECT
    mockSql.queueResult([]); // INSERT

    await postConfirmationHandler(confirmationEvent({ email: "  NehaSen@Student.UBC.ca " }));

    expect(mockSql.calls[0]).toContain("WHERE lower(user_email) = ?");
    expect(mockSql.values[0]).toEqual(["nehasen@student.ubc.ca"]);
    expect(mockSql.calls[1]).toContain('WHERE NOT EXISTS (SELECT 1 FROM "Users" WHERE lower(user_email) = ?)');
    expect(mockSql.values[1][0]).toBe("nehasen@student.ubc.ca");
    expect(mockSql.values[1][6]).toBe("nehasen@student.ubc.ca");
  });

  it("creates the row with NULL names when name attributes are absent", async () => {
    mockSql.queueResult([]); // SELECT
    mockSql.queueResult([]); // INSERT

    await postConfirmationHandler(confirmationEvent()); // no given/family name

    expect(mockSql.values[1]).toEqual([
      "nehasen@student.ubc.ca",
      "nehasen@student.ubc.ca",
      null,
      null,
      null,
      "student",
      "nehasen@student.ubc.ca", // the case-insensitive duplicate guard (L9)
    ]);
  });

  it("still returns the event and still attempts group assignment when the DB write fails", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockSql.queueError(new Error("db down")); // SELECT throws

    const event = confirmationEvent();
    const res = await postConfirmationHandler(event);

    expect(res).toBe(event); // confirmation not broken
    expect(spy).toHaveBeenCalled();
    // group assignment (default student) still attempted despite DB failure
    const addCall = mockCognitoSend.mock.calls.find(
      ([c]) => c.input && c.input.GroupName !== undefined
    );
    expect(addCall![0].input.GroupName).toBe("student");
    spy.mockRestore();
  });

  it("still returns the event when Cognito group assignment fails", async () => {
    mockSql.queueResult([]); // SELECT
    mockSql.queueResult([]); // INSERT
    mockCognitoSend.mockRejectedValueOnce(new Error("cognito down"));
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});

    const event = confirmationEvent();
    const res = await postConfirmationHandler(event);

    expect(res).toBe(event);
    spy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// PostAuthentication: adjustUserRoles self-heal net
// ---------------------------------------------------------------------------
describe("adjustUserRoles (PostAuthentication) — self-heal net", () => {
  it("creates a missing row on next sign-in, seeding the role from the Cognito student group", async () => {
    mockGroups = ["student"];
    mockSql.queueResult([]); // SELECT roles -> no row

    const event = confirmationEvent({ given_name: "Neha", family_name: "Sen" });
    const res = await postAuthHandler(event);

    expect(res).toBe(event);
    // list groups (SELECT) then the self-heal INSERT
    expect(mockSql.calls[0]).toContain(SELECT_ROLES);
    expect(mockSql.calls[1]).toContain(INSERT_ROW);
    expect(mockSql.calls[1]).toContain("ON CONFLICT (user_email) DO NOTHING");
    expect(mockSql.values[1]).toEqual([
      "nehasen@student.ubc.ca",
      "nehasen@student.ubc.ca",
      "Neha",
      "Sen",
      "Neha",
      "student",
    ]);
    // never reads a role from client input; never mutates Cognito groups here
    const groupMutation = mockCognitoSend.mock.calls.find(
      ([c]) => c.input && c.input.GroupName !== undefined
    );
    expect(groupMutation).toBeUndefined();
  });

  it("seeds the admin role when Cognito says the (missing-row) user is an admin", async () => {
    mockGroups = ["admin", "student"];
    mockSql.queueResult([]); // no row

    await postAuthHandler(confirmationEvent());

    expect(mockSql.values[1][5]).toBe("admin");
  });

  it("defaults to student when the user is in no known role group", async () => {
    mockGroups = [];
    mockSql.queueResult([]); // no row

    await postAuthHandler(confirmationEvent());

    expect(mockSql.values[1][5]).toBe("student");
  });

  it("does NOT insert when a row already exists (matching roles => no-op)", async () => {
    mockGroups = ["student"];
    mockSql.queueResult([{ roles: ["student"] }]); // existing row

    await postAuthHandler(confirmationEvent());

    // only the SELECT ran; no self-heal INSERT
    const inserts = mockSql.calls.filter((c) => c.includes(INSERT_ROW));
    expect(inserts).toHaveLength(0);
  });});

// ---------------------------------------------------------------------------
// PostAuthentication: never sync roles from an unverified email
// ---------------------------------------------------------------------------
describe("adjustUserRoles — email case (security review L9)", () => {
  it("finds the row case-insensitively with the lower-cased email", async () => {
    mockGroups = ["student"];
    mockSql.queueResult([{ roles: ["student"] }]); // existing row (any case)

    await postAuthHandler(confirmationEvent({ email: "NehaSen@Student.UBC.ca" }));

    expect(mockSql.calls[0]).toContain("WHERE lower(user_email) = ?");
    expect(mockSql.values[0]).toEqual(["nehasen@student.ubc.ca"]);
    // The row exists, so no self-heal INSERT adds a second one.
    expect(mockSql.calls.some((c) => c.includes(INSERT_ROW))).toBe(false);
  });
});

describe("adjustUserRoles — unverified email", () => {
  // The escalation this guards: a student changes their (unverified) email to an
  // instructor's address, then signs in. Syncing would look up the instructor's
  // DB row and move the student into the instructor group.
  it("does nothing when the email is unverified, even if that email has a higher DB role", async () => {
    mockGroups = ["student"];
    mockSql.queueResult([{ roles: ["instructor"] }]); // would be the victim's row

    const event = confirmationEvent({ email: "instructor@ubc.ca", email_verified: "false" });
    const result = await postAuthHandler(event);

    expect(result).toBe(event); // sign-in still completes
    expect(mockSql.calls).toHaveLength(0); // no lookup, no self-heal insert
    expect(mockCognitoSend).not.toHaveBeenCalled(); // no group change
  });

  it("does nothing when email_verified is absent", async () => {
    mockGroups = ["student"];
    const event = confirmationEvent();
    delete event.request.userAttributes.email_verified;

    await postAuthHandler(event);

    expect(mockSql.calls).toHaveLength(0);
    expect(mockCognitoSend).not.toHaveBeenCalled();
  });

  it("still syncs the group from the DB role when the email is verified", async () => {
    mockGroups = ["student"];
    mockSql.queueResult([{ roles: ["instructor"] }]);

    await postAuthHandler(confirmationEvent({ email: "instructor@ubc.ca" }));

    const groupChanges = mockCognitoSend.mock.calls
      .map(([cmd]) => cmd?.input?.GroupName)
      .filter(Boolean);
    expect(groupChanges).toEqual(["student", "instructor"]); // removed, then added
  });
});
