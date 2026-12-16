/**
 * Module topic suggestions (POST instructor/generate_topics).
 *
 * Generation waits while any file is still being processed, then uses the
 * topics of the files that have them. A failed file, or a completed file whose
 * best-effort extraction failed, is skipped: waiting for it kept the module at
 * "processing" for good (CLAUDE_HISTORY.md, 2026-12-15).
 */
const mockSend = jest.fn();
jest.mock(
  "@aws-sdk/client-bedrock-runtime",
  () => ({
    BedrockRuntimeClient: jest.fn().mockImplementation(() => ({ send: mockSend })),
    InvokeModelCommand: jest.fn().mockImplementation((input) => input),
  }),
  { virtual: true }
);

const { generateModuleTopics } = require("../lambda/lib/generateTopics.js");

type Row = Record<string, unknown>;

/** Fake postgres.js tag: first call returns `files`, later calls (the UPDATE) return []. */
function fakeSql(files: Row[]) {
  const calls: string[] = [];
  const sql = (strings: TemplateStringsArray) => {
    calls.push(strings.join("?"));
    return Promise.resolve(calls.length === 1 ? files : []);
  };
  return { sql, calls };
}

function file(id: string, status: string, topics?: string[]): Row {
  return {
    file_id: id,
    filename: `${id}.pdf`,
    filetype: "pdf",
    processing_status: status,
    metadata: topics
      ? JSON.stringify({ topic_extraction: { topics, learning_objectives: [`Understand ${topics[0]}`] } })
      : null,
  };
}

beforeEach(() => mockSend.mockReset());

test("waits while a file is still being processed", async () => {
  const { sql, calls } = fakeSql([file("a", "complete", ["Sorting"]), file("b", "enriching")]);

  const result = await generateModuleTopics("m1", sql);

  expect(result.body).toEqual({ status: "processing", ready: 1, total: 2 });
  expect(calls).toHaveLength(1); // no UPDATE
  expect(mockSend).not.toHaveBeenCalled();
});

test("skips a failed file instead of waiting for it", async () => {
  const { sql, calls } = fakeSql([file("a", "complete", ["Sorting", "Graphs"]), file("b", "failed")]);

  const result = await generateModuleTopics("m1", sql);

  expect(result.statusCode).toBe(200);
  expect(result.body.topics).toEqual(["Sorting", "Graphs"]);
  expect(result.body.source_file_ids).toEqual(["a"]);
  expect(calls[1]).toContain('UPDATE "Course_Modules"');
});

test("skips a completed file whose topic extraction failed", async () => {
  const { sql } = fakeSql([file("a", "complete", ["Sorting"]), file("b", "complete")]);

  const result = await generateModuleTopics("m1", sql);

  expect(result.body.topics).toEqual(["Sorting"]);
  expect(result.body.source_file_count).toBe(1);
});

test("ignores topics on a failed file", async () => {
  // Enrichment can store topics and then crash before 'complete'.
  const { sql } = fakeSql([file("a", "complete", ["Sorting"]), file("b", "failed", ["Stale"])]);

  const result = await generateModuleTopics("m1", sql);

  expect(result.body.topics).toEqual(["Sorting"]);
});

test("reports no_topics, without writing, when no file has topics", async () => {
  const { sql, calls } = fakeSql([file("a", "failed"), file("b", "complete")]);

  const result = await generateModuleTopics("m1", sql);

  expect(result.body).toEqual({ status: "no_topics", topics: [], learning_objectives: [], skipped: 2 });
  expect(calls).toHaveLength(1);
});

test("plain-text legacy metadata is skipped, not a crash", async () => {
  const legacy = { ...file("b", "complete"), metadata: "lecture notes from 2024" };
  const { sql } = fakeSql([file("a", "complete", ["Sorting"]), legacy]);

  const result = await generateModuleTopics("m1", sql);

  expect(result.body.topics).toEqual(["Sorting"]);
});

test("more than 5 topics are consolidated by the model", async () => {
  mockSend.mockResolvedValue({
    body: new TextEncoder().encode(
      JSON.stringify({
        content: [{ text: JSON.stringify({ topics: ["Algorithms"], learning_objectives: ["Analyze algorithms"] }) }],
      })
    ),
  });
  const { sql } = fakeSql([
    file("a", "complete", ["Sorting", "Searching", "Graphs"]),
    file("b", "complete", ["Trees", "Heaps", "Hashing"]),
  ]);

  const result = await generateModuleTopics("m1", sql);

  expect(mockSend).toHaveBeenCalledTimes(1);
  expect(result.body.topics).toEqual(["Algorithms"]);
  expect(result.body.raw_topics).toHaveLength(6);
});
