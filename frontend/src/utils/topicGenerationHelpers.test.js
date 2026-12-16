import { describe, it, expect } from "vitest"
import { shouldAutoGenerate } from "./topicGenerationHelpers"

describe("shouldAutoGenerate", () => {
  it("fires once every file is complete or failed and one completed", () => {
    expect(shouldAutoGenerate({ a: { status: "complete" }, b: { status: "failed" } })).toBe(true)
  })

  it("waits for a file still processing", () => {
    expect(shouldAutoGenerate({ a: { status: "complete" }, b: { status: "enriching" } })).toBe(false)
  })

  it("waits for a 'Still processing' (timed_out) file: it's still polled and will finish", () => {
    expect(shouldAutoGenerate({ a: { status: "complete" }, b: { status: "timed_out" } })).toBe(false)
  })

  it("doesn't fire when nothing completed", () => {
    expect(shouldAutoGenerate({ a: { status: "failed" } })).toBe(false)
    expect(shouldAutoGenerate({})).toBe(false)
  })
})
