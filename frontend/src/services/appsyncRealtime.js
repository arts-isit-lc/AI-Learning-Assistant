/**
 * Connection details for an AppSync realtime (graphql-ws) subscription.
 *
 * The realtime API's Lambda authorizer requires the signed-in user's Cognito ID
 * token (the same token the REST API takes). It is sent twice, as AppSync
 * expects: base64-encoded in the connection URL's `header` parameter, and in
 * each `start` message's `extensions.authorization`.
 *
 * Returns null when realtime isn't configured or there is no token; callers then
 * rely on their non-realtime fallback (the chat POST response, the export poll).
 *
 * @param {{ toString(): string } | string | null | undefined} idToken
 * @returns {{ url: string, authorization: { host: string, Authorization: string } } | null}
 */
export function realtimeConnection(idToken) {
  const httpUrl = import.meta.env.VITE_GRAPHQL_WS_URL
  if (!httpUrl || !idToken) return null

  const host = new URL(httpUrl).hostname
  const wsUrl = new URL(httpUrl.replace("https://", "wss://"))
  wsUrl.hostname = wsUrl.hostname.replace("appsync-api", "appsync-realtime-api")

  const authorization = { host, Authorization: String(idToken) }
  return {
    url: `${wsUrl.toString()}?header=${btoa(JSON.stringify(authorization))}&payload=e30=`,
    authorization,
  }
}
