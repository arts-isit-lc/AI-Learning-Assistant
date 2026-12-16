import { describe, it, expect, vi, beforeEach } from "vitest"
import { renderHook, act } from "@testing-library/react"

const get = vi.fn()
vi.mock("@/services/api", () => ({ default: { get: (...a) => get(...a) } }))

import { useFileUpload } from "./useFileUpload"
import { MAX_UPLOAD_BYTES } from "@/constants/uploadConfig"

/** Records what the hook sends and completes with the given status. */
class FakeXHR {
  static last = null
  static status = 204
  constructor() {
    this.upload = {}
    this.headers = {}
    FakeXHR.last = this
  }
  open(method, url) {
    this.method = method
    this.url = url
  }
  setRequestHeader(name, value) {
    this.headers[name] = value
  }
  send(body) {
    this.body = body
    this.status = FakeXHR.status
    queueMicrotask(() => this.onload())
  }
}

function fileOfSize(bytes, name = "notes.pdf") {
  const file = new File(["x"], name, { type: "application/pdf" })
  Object.defineProperty(file, "size", { value: bytes })
  return file
}

beforeEach(() => {
  get.mockReset()
  FakeXHR.last = null
  FakeXHR.status = 204
  vi.stubGlobal("XMLHttpRequest", FakeXHR)
})

const options = { courseId: "c1", moduleId: "m1", moduleName: "Intro" }

describe("useFileUpload (security review L4)", () => {
  it("posts the signed form fields before the file when the backend returns a POST form", async () => {
    get.mockResolvedValue({
      upload: { url: "https://bucket.s3.amazonaws.com/", fields: { key: "k", "Content-Type": "application/pdf", policy: "p" } },
      file_id: "f1",
      content_type: "application/pdf",
    })
    const { result } = renderHook(() => useFileUpload(options))

    await act(async () => {
      await result.current.uploadFile(fileOfSize(1024))
    })

    const xhr = FakeXHR.last
    expect(xhr.method).toBe("POST")
    expect(xhr.url).toBe("https://bucket.s3.amazonaws.com/")
    expect(xhr.body).toBeInstanceOf(FormData)
    expect([...xhr.body.keys()]).toEqual(["key", "Content-Type", "policy", "file"])
    expect(result.current.fileStates.f1.status).toBe("upload_complete")
  })

  it("still uploads with PUT when the backend returns the older presigned URL", async () => {
    get.mockResolvedValue({ presignedurl: "https://signed/put", file_id: "f2", content_type: "application/pdf" })
    const { result } = renderHook(() => useFileUpload(options))

    await act(async () => {
      await result.current.uploadFile(fileOfSize(1024))
    })

    expect(FakeXHR.last.method).toBe("PUT")
    expect(FakeXHR.last.headers["Content-Type"]).toBe("application/pdf")
  })

  it("refuses a file over the limit before asking for an upload URL", async () => {
    const { result } = renderHook(() => useFileUpload(options))

    let error
    await act(async () => {
      error = await result.current.uploadFile(fileOfSize(MAX_UPLOAD_BYTES + 1)).catch((e) => e)
    })

    expect(error.message).toContain("the limit is 200 MB")
    expect(get).not.toHaveBeenCalled()
    expect(FakeXHR.last).toBeNull()
    const states = Object.values(result.current.fileStates)
    expect(states).toHaveLength(1)
    expect(states[0].status).toBe("upload_failed")
  })

  it("marks the file failed when S3 rejects the upload (e.g. over the policy's size)", async () => {
    get.mockResolvedValue({ upload: { url: "https://bucket.s3.amazonaws.com/", fields: {} }, file_id: "f3" })
    FakeXHR.status = 400
    const { result } = renderHook(() => useFileUpload(options))

    await act(async () => {
      await result.current.uploadFile(fileOfSize(1024)).catch(() => null)
    })

    expect(result.current.fileStates.f3.status).toBe("upload_failed")
  })
})
