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

// Security review M4: the request Lambdas logged every response body, so chat
// transcripts, names, emails, access codes and presigned URLs reached CloudWatch.
describe("Lambdas never log response bodies or query results", () => {
  const RESPONSE_DUMPS: Array<[string, RegExp]> = [
    ["console.log of the response", /console\.(log|info|debug)\(\s*(response|response\.body)\s*\)/],
    ["JSON.stringify(response)", /console\.(log|info|debug)\(\s*JSON\.stringify\(\s*response\s*\)/],
    ["admin query results", /console\.log\(\s*(newCourse|modulesResult|studentModuleInsertions|enrolment_id)\s*\)/],
    ["Python response logged in an f-string", /logger\.(info|debug)\(f"[^"]*\{(response|response_data|delete_response)\}/],
  ];

  const files = sourceFiles(LAMBDA_DIR).concat(
    sourceFiles(path.join(__dirname, "..", "sqsTrigger", "src"))
  );

  it.each(RESPONSE_DUMPS)("no %s", (_label, pattern) => {
    const offenders = files.filter((f) => pattern.test(fs.readFileSync(f, "utf8")));
    expect(offenders.map((f) => path.relative(path.join(__dirname, ".."), f))).toEqual([]);
  });
});

// Security review L11: connections to the RDS Proxy verify its certificate and
// host name. "require" only encrypts. The initializer is the one exception: it
// connects straight to the instance, whose RDS CA isn't in the system bundle.
describe("database connections verify the proxy's certificate", () => {
  const ROOT = path.join(__dirname, "..");
  const files = [
    ...sourceFiles(LAMBDA_DIR),
    ...sourceFiles(path.join(ROOT, "sqsTrigger", "src")),
    ...sourceFiles(path.join(ROOT, "chatbot_v2", "src")),
    ...sourceFiles(path.join(ROOT, "multimodal_rag_v2")),
  ].filter((f) => !f.includes(`${path.sep}initializer${path.sep}`) && !f.includes("eval_harness"));

  it("no connection only encrypts (sslmode=require / ssl: 'require')", () => {
    const pattern = /sslmode\s*=\s*["']?require\b|['"]sslmode['"]\s*:\s*['"]require['"]|\bssl:\s*['"]require['"]/;
    const offenders = files.filter((f) => pattern.test(fs.readFileSync(f, "utf8")));
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([]);
  });

  it("every Python file that sets sslmode uses verify-full with the CA bundle", () => {
    const python = files.filter((f) => f.endsWith(".py") && /sslmode/.test(fs.readFileSync(f, "utf8")));
    expect(python.length).toBeGreaterThanOrEqual(12);
    for (const f of python) {
      const src = fs.readFileSync(f, "utf8");
      expect({ file: path.relative(ROOT, f), ok: /verify-full/.test(src) && /RDS_PROXY_CA_BUNDLE = "\/etc\/pki\/tls\/certs\/ca-bundle\.crt"/.test(src) })
        .toEqual({ file: path.relative(ROOT, f), ok: true });
    }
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
