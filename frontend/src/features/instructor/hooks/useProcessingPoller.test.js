import { describe, it, expect, vi, beforeEach } from "vitest"
import { renderHook, waitFor, act } from "@testing-library/react"

const { apiClient } = vi.hoisted(() => ({
  apiClient: { get: vi.fn() },
}))
vi.mock("@/services/api", () => ({ default: apiClient }))

import { useProcessingPoller } from "./useProcessingPoller"

const REASON = "This PDF has 1200 pages; the limit is 1000. Split it into smaller files and upload them separately."

beforeEach(() => {
  apiClient.get.mockReset()
})

describe("useProcessingPoller", () => {
  it("keeps why a failed file failed (CLAUDE_HISTORY.md, 2026-12-15)", async () => {
    apiClient.get.mockResolvedValue({
      files: [{ file_id: "f1", processing_status: "failed", processing_error: REASON }],
    })
    const { result } = renderHook(() => useProcessingPoller({ moduleId: "m1" }))

    act(() => result.current.addTrackedFiles([{ fileId: "f1" }]))

    await waitFor(() => expect(result.current.trackedFiles.f1.status).toBe("failed"))
    expect(result.current.trackedFiles.f1.processingError).toBe(REASON)
    expect(apiClient.get).toHaveBeenCalledWith("instructor/file_processing_statuses", { module_id: "m1" })
  })

  it("has no reason while a file is still processing", async () => {
    apiClient.get.mockResolvedValue({
      files: [{ file_id: "f1", processing_status: "ingesting" }],
    })
    const { result } = renderHook(() => useProcessingPoller({ moduleId: "m1" }))

    act(() => result.current.addTrackedFiles([{ fileId: "f1" }]))

    await waitFor(() => expect(result.current.trackedFiles.f1.status).toBe("ingesting"))
    expect(result.current.trackedFiles.f1.processingError).toBeNull()
  })
})
