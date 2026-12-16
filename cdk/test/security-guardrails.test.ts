/**
 * Source-level guardrails for two security fixes, so they can't quietly return:
 *
 *  1. No Lambda logs its whole event. API Gateway events carry the caller's
 *     bearer token (authorizationToken, or headers.Authorization), and AppSync
 *     resolver events carry the publisher's SigV4 headers and session token.
 *  2. Course access codes come from a CSPRNG, not Math.random (whose output can
 *     be predicted from earlier values).
 */
import * as fs from "fs";
import * as path from "path";

const LAMBDA_DIR = path.join(__dirname, "..", "lambda");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__pycache__") continue;
      out.push(...sourceFiles(full));
    } else if (/\.(js|py)$/.test(entry.name) && !/^test_|\.test\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("Lambdas never log their whole event", () => {
  const EVENT_DUMPS: Array<[string, RegExp]> = [
    ["Powertools log_event=True", /log_event\s*=\s*True/],
    ["console.log of the event", /console\.(log|info|debug|warn|error)\([^)]*\bevent\s*\)/],
    ["JSON.stringify(event)", /JSON\.stringify\(\s*event\s*\)/],
    ["event passed as a log extra", /extra\s*=\s*\{\s*["']event["']\s*:\s*event\s*\}/],
  ];

  const files = sourceFiles(LAMBDA_DIR);

  it("finds the Lambda sources", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it.each(EVENT_DUMPS)("no %s", (_label, pattern) => {
    const offenders = files.filter((f) => pattern.test(fs.readFileSync(f, "utf8")));
    expect(offenders.map((f) => path.relative(LAMBDA_DIR, f))).toEqual([]);
  });
});

describe("Course access codes use a CSPRNG", () => {
  function functionBody(file: string, name: string): string {
    const src = fs.readFileSync(file, "utf8");
    const start = src.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    return src.slice(start, src.indexOf("\n}", start) + 2);
  }

  it.each([
    ["lambda/lib/instructorFunction.js", "randomInt("],
    ["lambda/adminFunction/duplicateHelpers.js", "randomInt("],
    ["../frontend/src/features/admin/CreateCourse.jsx", "crypto.getRandomValues("],
  ])("%s generates codes with %s, never Math.random", (rel, csprng) => {
    const body = functionBody(path.join(__dirname, "..", rel), "generateAccessCode");
    expect(body).toContain(csprng);
    expect(body).not.toMatch(/Math\.random\s*\(/);
  });

  it("duplicateHelpers codes are well-formed, distinct and use every character", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { generateAccessCode } = require("../lambda/adminFunction/duplicateHelpers.js");
    const codes = Array.from({ length: 2000 }, () => generateAccessCode());
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    }
    expect(new Set(codes).size).toBe(codes.length);
    const used = new Set(codes.join("").replace(/-/g, ""));
    expect(used.size).toBe(36);
  });
});
