import { useCallback, useEffect, useRef } from "react"
import { getAuth } from "@/services/api"
import { realtimeConnection } from "@/services/appsyncRealtime"

const NOTIFY_TIMEOUT_MS = 180000

/**
 * Subscribe to an AppSync `onNotify(request_id)` event for a long-running backend
 * job (chat-log export). Ported from the legacy inline WebSocket, modeled on the
 * student `useChatStream` setup (Cognito ID token auth, graphql-ws protocol).
 *
 * `subscribe(requestId, { onNotify })` opens the socket and RESOLVES its promise
 * once the subscription is confirmed (`start_ack`) — so the caller can POST the
 * job only after the subscription is live and can't miss the notification. When
 * the notification arrives, `onNotify(message)` fires and the socket closes.
 */
export function useJobNotification() {
  const wsRef = useRef(null)
  const timerRef = useRef(null)
  // Bumped by close(): a subscribe still fetching its token when close() runs
  // must not open a socket afterwards.
  const generationRef = useRef(0)

  const close = useCallback(() => {
    generationRef.current += 1
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
    if (wsRef.current) {
      try {
        wsRef.current.close()
      } catch {
        // ignore
      }
      wsRef.current = null
    }
  }, [])

  const subscribe = useCallback(
    async (requestId, { onNotify } = {}) => {
      if (!import.meta.env.VITE_GRAPHQL_WS_URL) {
        throw new Error("Realtime notifications are not configured.")
      }
      const generation = generationRef.current
      // The realtime API authorizes with the user's Cognito ID token.
      const { token } = await getAuth()
      if (generation !== generationRef.current) {
        throw new Error("Notification subscription was cancelled.")
      }
      const connection = realtimeConnection(token)
      if (!connection) {
        throw new Error("Realtime notifications are not configured.")
      }

      return new Promise((resolve, reject) => {
        try {
          const ws = new WebSocket(connection.url, "graphql-ws")
          wsRef.current = ws

          ws.onopen = () => {
            ws.send(JSON.stringify({ type: "connection_init" }))
            ws.send(
              JSON.stringify({
                id: requestId,
                type: "start",
                payload: {
                  data: JSON.stringify({
                    query:
                      "subscription OnNotify($request_id: String!) { onNotify(request_id: $request_id) { message request_id } }",
                    variables: { request_id: requestId },
                  }),
                  extensions: {
                    authorization: connection.authorization,
                  },
                },
              })
            )
          }

          ws.onmessage = (event) => {
            const message = JSON.parse(event.data)
            if (message.type === "start_ack") {
              resolve()
            } else if (message.type === "data" && message.payload?.data?.onNotify) {
              onNotify?.(message.payload.data.onNotify.message)
              close()
            } else if (message.type === "error" || message.type === "connection_error") {
              reject(new Error("Notification subscription failed."))
              close()
            }
          }

          ws.onerror = () => {
            reject(new Error("Notification connection error."))
            close()
          }

          timerRef.current = setTimeout(close, NOTIFY_TIMEOUT_MS)
        } catch (err) {
          reject(err)
        }
      })
    },
    [close]
  )

  useEffect(() => close, [close])

  return { subscribe, close }
}
