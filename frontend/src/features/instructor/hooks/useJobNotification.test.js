import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act, waitFor } from "@testing-library/react"

class MockWebSocket {
  constructor(url, protocol) {
    this.url = url
    this.protocol = protocol
    this.readyState = 1
    this.sent = []
    MockWebSocket.instances.push(this)
  }
  send(data) {
    this.sent.push(data)
  }
  close() {
    this.readyState = 3
    this.onclose?.()
  }
}
MockWebSocket.instances = []

const getAuth = vi.fn()
vi.mock("@/services/api", () => ({ getAuth: (...a) => getAuth(...a) }))

import { useJobNotification } from "./useJobNotification"

const decodeHeader = (url) => JSON.parse(atob(new URL(url).searchParams.get("header")))

beforeEach(() => {
  MockWebSocket.instances = []
  vi.stubGlobal("WebSocket", MockWebSocket)
  vi.stubEnv("VITE_GRAPHQL_WS_URL", "https://abc.appsync-api.us-east-1.amazonaws.com/graphql")
  getAuth.mockReset()
  getAuth.mockResolvedValue({ token: { toString: () => "id.jwt.token" } })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("useJobNotification", () => {
  it("resolves on start_ack and fires onNotify on the notification", async () => {
    const { result } = renderHook(() => useJobNotification())
    const onNotify = vi.fn()
    let resolved = false

    act(() => {
      result.current.subscribe("req-1", { onNotify }).then(() => {
        resolved = true
      })
    })

    // The socket opens once the ID token has been fetched.
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1))
    const ws = MockWebSocket.instances.at(-1)
    act(() => ws.onopen?.())
    // subscribed to OnNotify with the request id
    expect(ws.sent.some((s) => s.includes("OnNotify") && s.includes("req-1"))).toBe(true)

    act(() => ws.onmessage({ data: JSON.stringify({ type: "start_ack" }) }))
    await waitFor(() => expect(resolved).toBe(true))

    act(() =>
      ws.onmessage({
        data: JSON.stringify({ type: "data", payload: { data: { onNotify: { message: "ready" } } } }),
      })
    )
    expect(onNotify).toHaveBeenCalledWith("ready")
  })

  it("authorizes with the Cognito ID token, not an API key", async () => {
    const { result } = renderHook(() => useJobNotification())
    act(() => {
      result.current.subscribe("req-1", { onNotify: vi.fn() }).catch(() => {})
    })
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1))
    const ws = MockWebSocket.instances[0]

    expect(ws.url.startsWith("wss://abc.appsync-realtime-api.us-east-1.amazonaws.com/graphql?")).toBe(true)
    expect(decodeHeader(ws.url)).toEqual({
      host: "abc.appsync-api.us-east-1.amazonaws.com",
      Authorization: "id.jwt.token",
    })

    act(() => ws.onopen?.())
    const start = ws.sent.map((m) => JSON.parse(m)).find((m) => m.type === "start")
    expect(start.payload.extensions.authorization.Authorization).toBe("id.jwt.token")
    expect(ws.sent.join("")).not.toContain("API_KEY")
  })

  it("does not open a socket if closed while the token is being fetched", async () => {
    let release
    getAuth.mockReturnValue(new Promise((r) => (release = r)))
    const { result } = renderHook(() => useJobNotification())

    let pending
    act(() => {
      pending = result.current.subscribe("req-3", { onNotify: vi.fn() })
    })
    act(() => result.current.close())
    release({ token: "id.jwt.token" })

    await expect(pending).rejects.toThrow("cancelled")
    expect(MockWebSocket.instances).toHaveLength(0)
  })

  it("rejects when the user has no session", async () => {
    getAuth.mockRejectedValue(new Error("not signed in"))
    const { result } = renderHook(() => useJobNotification())
    await expect(result.current.subscribe("req-4", { onNotify: vi.fn() })).rejects.toThrow()
    expect(MockWebSocket.instances).toHaveLength(0)
  })

  it("rejects when realtime is not configured", async () => {
    vi.stubEnv("VITE_GRAPHQL_WS_URL", "")
    const { result } = renderHook(() => useJobNotification())
    await expect(result.current.subscribe("req-2", { onNotify: vi.fn() })).rejects.toThrow()
  })
})
