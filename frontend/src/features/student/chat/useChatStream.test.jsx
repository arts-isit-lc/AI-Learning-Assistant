import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { queryKeys } from "@/services/queryKeys"

// Controllable WebSocket the test drives (open / chunk / done).
class MockWebSocket {
  static last = null
  constructor(url, protocol) {
    this.url = url
    this.protocol = protocol
    this.sent = []
    MockWebSocket.last = this
  }
  send(data) {
    this.sent.push(data)
  }
  close() {
    this.closed = true
  }
  open() {
    this.onopen?.()
  }
  emit(payload) {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }
}

const chunk = (c) => ({ type: "data", payload: { data: { onChatChunk: { chunk: c } } } })
const done = (extra) => ({ type: "data", payload: { data: { onChatChunk: { done: true, ...extra } } } })

const getAuth = vi.fn().mockResolvedValue({ email: "e@x.com", token: { toString: () => "id.jwt.token" } })
const postRaw = vi.fn().mockResolvedValue({ ok: false })
const putRaw = vi.fn().mockResolvedValue({ ok: true })
vi.mock("@/services/api", () => ({
  default: {
    getAuth: (...a) => getAuth(...a),
    postRaw: (...a) => postRaw(...a),
    putRaw: (...a) => putRaw(...a),
  },
}))

import { useChatStream, rateLimitMessage } from "./useChatStream"

function makeWrapper() {
  const client = new QueryClient()
  const Wrapper = ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { client, Wrapper }
}

beforeEach(() => {
  vi.stubEnv("VITE_GRAPHQL_WS_URL", "https://abc.appsync-api.us-east-1.amazonaws.com/graphql")
  global.WebSocket = MockWebSocket
  MockWebSocket.last = null
  postRaw.mockResolvedValue({ ok: false })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

const session = { session_id: "s1", session_name: "New chat" }
const messagesKey = queryKeys.sessions.messages("s1")

describe("useChatStream", () => {
  it("authorizes the stream with the Cognito ID token, not an API key", async () => {
    const { Wrapper } = makeWrapper()
    const { result } = renderHook(() => useChatStream({ courseId: "c1", moduleId: "m1" }), {
      wrapper: Wrapper,
    })

    await act(async () => {
      await result.current.runTurn({ session, messageContent: "hi" })
    })

    const ws = MockWebSocket.last
    const header = JSON.parse(atob(new URL(ws.url).searchParams.get("header")))
    expect(header).toEqual({ host: "abc.appsync-api.us-east-1.amazonaws.com", Authorization: "id.jwt.token" })

    act(() => ws.open())
    const start = ws.sent.map((m) => JSON.parse(m)).find((m) => m.type === "start")
    expect(start.payload.extensions.authorization.Authorization).toBe("id.jwt.token")
    expect(JSON.parse(start.payload.data).variables).toEqual({ session_id: "s1" })
    expect(ws.sent.join("")).not.toContain("API_KEY")
  })

  it("ends the turn with the retry banner when the chatbot refuses access", async () => {
    postRaw.mockImplementation(async (path) =>
      path === "student/chatbot-v2" ? { ok: false, status: 403 } : { ok: true }
    )
    const { Wrapper } = makeWrapper()
    const { result } = renderHook(() => useChatStream({ courseId: "c1", moduleId: "m1" }), {
      wrapper: Wrapper,
    })

    await act(async () => {
      await result.current.runTurn({ session, messageContent: "hi" })
    })

    // No watchdog wait: the 403 finalizes the turn as an error.
    await waitFor(() => expect(result.current.retryError).toMatchObject({ sessionId: "s1", messageContent: "hi" }))
    expect(result.current.isTyping).toBe(false)
    postRaw.mockReset()
  })

  it("tells the student when they can continue after the hourly limit (429)", async () => {
    postRaw.mockImplementation(async (path) =>
      path === "student/chatbot-v2"
        ? { ok: false, status: 429, json: async () => ({ error: "rate_limited", retry_after_seconds: 600 }) }
        : { ok: true }
    )
    const { Wrapper } = makeWrapper()
    const { result } = renderHook(() => useChatStream({ courseId: "c1", moduleId: "m1" }), {
      wrapper: Wrapper,
    })

    await act(async () => {
      await result.current.runTurn({ session, messageContent: "hi" })
    })

    await waitFor(() =>
      expect(result.current.retryError).toMatchObject({
        sessionId: "s1",
        message: "You've sent a lot of messages this hour. You can continue in about 10 minutes.",
      })
    )
    expect(result.current.isTyping).toBe(false)
    postRaw.mockReset()
  })

  it.each([
    [600, "in about 10 minutes"],
    [30, "in about 1 minute"],
    [undefined, "later"],
  ])("rateLimitMessage(%s) says %s", (seconds, phrase) => {
    expect(rateLimitMessage(seconds)).toContain(phrase)
  })

  it("streams a turn and writes the final message into the messages cache", async () => {
    const { client, Wrapper } = makeWrapper()
    const { result } = renderHook(() => useChatStream({ courseId: "c1", moduleId: "m1" }), {
      wrapper: Wrapper,
    })

    await act(async () => {
      await result.current.runTurn({ session, messageContent: "hi" })
    })

    // optimistic student message appended to the cache
    expect(client.getQueryData(messagesKey)).toEqual([
      expect.objectContaining({ message_content: "hi", student_sent: true }),
    ])

    const ws = MockWebSocket.last
    expect(ws).toBeTruthy()

    act(() => ws.open())
    expect(result.current.isStreaming).toBe(true)

    act(() => ws.emit(chunk("Hello ")))
    act(() => ws.emit(chunk("world")))
    await waitFor(() => expect(result.current.streamingText).toBe("Hello world"))

    act(() => ws.emit(done({ llm_output: "Hello world", session_name: "Greeting" })))

    await waitFor(() => expect(result.current.isStreaming).toBe(false))
    const msgs = client.getQueryData(messagesKey)
    expect(msgs).toHaveLength(2)
    expect(msgs[1]).toMatchObject({ student_sent: false, message_content: "Hello world" })
    expect(result.current.streamingText).toBe("")
    expect(result.current.isTyping).toBe(false)
  })

  it("invalidates module-progress + course-page after a turn so the completion badge refreshes", async () => {
    const { client, Wrapper } = makeWrapper()
    postRaw.mockResolvedValue({ ok: true }) // update_module_score settles
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    const { result } = renderHook(() => useChatStream({ courseId: "c1", moduleId: "m1" }), {
      wrapper: Wrapper,
    })

    await act(async () => {
      await result.current.runTurn({ session, messageContent: "final answer" })
    })
    const ws = MockWebSocket.last
    act(() => ws.open())
    act(() =>
      ws.emit(
        done({
          llm_output: "You did it!",
          llm_verdict: true,
          session_state: JSON.stringify({ module_complete: true }),
        })
      )
    )

    // sessionState from the terminal message is exposed for the UI.
    await waitFor(() => expect(result.current.sessionState).toEqual({ module_complete: true }))

    // Both progress queries are invalidated once the score write settles.
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: queryKeys.modules.progress("c1", "m1"),
      })
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.courses.page("c1") })
    })
  })

  it("surfaces a retry error when the stream terminates with an error", async () => {
    const { Wrapper } = makeWrapper()
    const { result } = renderHook(() => useChatStream({ courseId: "c1", moduleId: "m1" }), {
      wrapper: Wrapper,
    })

    await act(async () => {
      await result.current.runTurn({ session, messageContent: "hi" })
    })
    const ws = MockWebSocket.last
    act(() => ws.open())
    act(() => ws.emit(done({ error: true })))

    await waitFor(() => expect(result.current.retryError).toBeTruthy())
    expect(result.current.retryError).toMatchObject({ sessionId: "s1", messageContent: "hi" })
    expect(result.current.isStreaming).toBe(false)
  })
})
