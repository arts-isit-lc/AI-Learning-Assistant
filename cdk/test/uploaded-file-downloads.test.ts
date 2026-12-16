/**
 * Uploaded HTML downloads instead of opening as a live page.
 *
 * Uploaded files are served from presigned S3 URLs. An HTML upload opened that
 * way rendered as a live page at an AWS address (a phishing aid; it can't read
 * the app's tokens, which live on the app's origin). Presigned GETs for active
 * documents now carry response-content-disposition=attachment and an
 * octet-stream type, so the browser downloads them.
 *
 * (a) The helper. (b) GET /student/file_url signs with the overrides.
 */
export {};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { downloadOverrides, attachmentDisposition } = require("../lambda/lib/downloadOverrides.js");

describe("downloadOverrides", () => {
  it.each(["courses/c/m/u.html", "courses/c/m/u.htm", "courses/c/m/u.HTML", "x/figure.svg", "x/doc.xhtml"])(
    "forces a download for %s",
    (key) => {
      const o = downloadOverrides(key);
      expect(o.ResponseContentType).toBe("application/octet-stream");
      expect(o.ResponseContentDisposition).toMatch(/^attachment; filename="/);
    }
  );

  it.each(["courses/c/m/u.pdf", "courses/c/m/u.docx", "images/f.png", "courses/c/m/noext", "html/u.pdf"])(
    "leaves %s unchanged",
    (key) => {
      expect(downloadOverrides(key)).toEqual({});
    }
  );

  it("also checks the stored file type", () => {
    expect(downloadOverrides("courses/c/m/u", { fileType: "HTML" }).ResponseContentDisposition).toContain(
      "attachment"
    );
  });

  it("names the download after the user-facing file name", () => {
    const o = downloadOverrides("courses/c/m/u.html", { downloadName: "Week 1 notes.html" });
    expect(o.ResponseContentDisposition).toBe(
      "attachment; filename=\"Week 1 notes.html\"; filename*=UTF-8''Week%201%20notes.html"
    );
  });

  it("keeps quotes, newlines and non-ASCII out of the quoted name", () => {
    const value = attachmentDisposition('évil"\r\nX-Injected: 1.html');
    expect(value).not.toMatch(/[\r\n]/);
    expect(value).toContain('filename="_vil___X-Injected_ 1.html"');
    expect(value).toContain("filename*=UTF-8''%C3%A9vil___X-Injected%3A%201.html");
  });
});

// ---------------------------------------------------------------------------
// (b) GET /student/file_url
// ---------------------------------------------------------------------------

const mockQueue: any[][] = [];
const mockSql = ((..._args: any[]) => Promise.resolve(mockQueue.length ? mockQueue.shift() : [])) as any;
const commandInputs: any[] = [];

jest.mock("../lambda/lib/lib.js", () => ({
  initializeConnection: jest.fn(async () => {
    (global as any).sqlConnection = mockSql;
  }),
}));
jest.mock("../lambda/lib/accessControl.js", () => ({
  verifyStudentAccess: jest.fn(async () => "enrolment-1"),
  verifyStudentOwnsSession: jest.fn(),
  // The Active-course guard (security review M1); allowed here.
  studentCanUseCourse: jest.fn(async () => true),
}));
jest.mock(
  "@aws-sdk/client-s3",
  () => ({
    S3Client: class {},
    GetObjectCommand: class {
      constructor(input: any) {
        commandInputs.push(input);
      }
    },
  }),
  { virtual: true }
);
jest.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: jest.fn(async () => "https://signed") }), {
  virtual: true,
});
jest.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock(
  "@aws-sdk/lib-dynamodb",
  () => ({ DynamoDBDocumentClient: { from: () => ({ send: jest.fn() }) }, BatchGetCommand: class {} }),
  { virtual: true }
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require("../lambda/lib/studentFunction.js");

function fileUrlEvent() {
  return {
    httpMethod: "GET",
    resource: "/student/file_url",
    queryStringParameters: { file_id: "file-1" },
    requestContext: { authorizer: { email: "student@ubc.ca" } },
  } as any;
}

describe("GET /student/file_url", () => {
  beforeEach(() => {
    mockQueue.length = 0;
    commandInputs.length = 0;
    (global as any).sqlConnection = mockSql;
  });

  it("signs an HTML upload as a download named after the file", async () => {
    mockQueue.push(
      [{ file_id: "file-1", module_id: "m1", filepath: "courses/c1/m1/file-1.html", filename: "Notes", filetype: "html" }],
      [{ course_id: "c1" }]
    );

    const res = await handler(fileUrlEvent());

    expect(res.statusCode).toBe(200);
    expect(commandInputs).toHaveLength(1);
    expect(commandInputs[0]).toMatchObject({
      Key: "courses/c1/m1/file-1.html",
      ResponseContentType: "application/octet-stream",
      ResponseContentDisposition: "attachment; filename=\"Notes.html\"; filename*=UTF-8''Notes.html",
    });
  });

  it("signs a PDF unchanged, so it still opens in the reference panel", async () => {
    mockQueue.push(
      [{ file_id: "file-1", module_id: "m1", filepath: "courses/c1/m1/file-1.pdf", filename: "Notes", filetype: "pdf" }],
      [{ course_id: "c1" }]
    );

    const res = await handler(fileUrlEvent());

    expect(res.statusCode).toBe(200);
    expect(commandInputs[0]).not.toHaveProperty("ResponseContentDisposition");
    expect(commandInputs[0]).not.toHaveProperty("ResponseContentType");
  });
});
