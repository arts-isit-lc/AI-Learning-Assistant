/**
 * AppSync Lambda authorizer for the realtime API (chat streaming, job
 * notifications).
 *
 * Clients (the SPA's WebSocket subscriptions) must present a valid Cognito ID
 * token from this user pool and app client, in one of the app's groups, with a
 * verified email: the same rule as the API Gateway authorizers. Publishing
 * (sendChatChunk, sendNotification) is IAM-only in the schema (@aws_iam), so
 * only the backend Lambdas can push messages; this authorizer never sees those
 * requests.
 *
 * Previously this returned { isAuthorized: true } for any request, so anyone
 * with the public endpoint could subscribe to any session's stream or inject
 * messages into it.
 *
 * aws-jwt-verify comes from the jwt Lambda layer. USER_POOL_ID and
 * USER_POOL_CLIENT_ID are set by the stack (they are public identifiers).
 */
const { CognitoJwtVerifier } = require("aws-jwt-verify");

const MAX_CACHE_SECONDS = 300;

let verifier;

function getVerifier() {
  if (!verifier) {
    verifier = CognitoJwtVerifier.create({
      userPoolId: process.env.USER_POOL_ID,
      clientId: process.env.USER_POOL_CLIENT_ID,
      tokenUse: "id",
      groups: ["student", "instructor", "admin"],
    });
  }
  return verifier;
}

exports.handler = async (event) => {
  const token = event && event.authorizationToken;
  if (!token) {
    return { isAuthorized: false };
  }

  try {
    const payload = await getVerifier().verify(token);
    if (payload.email_verified !== true) {
      return { isAuthorized: false };
    }

    // AppSync caches this result per token. Never cache past the token's expiry.
    const secondsLeft = Math.floor(payload.exp - Date.now() / 1000);
    if (secondsLeft <= 0) {
      return { isAuthorized: false };
    }

    return {
      isAuthorized: true,
      // Lower-case, as in the API Gateway authorizers (security review L9).
      resolverContext: { userId: payload.sub, email: String(payload.email || "").trim().toLowerCase() },
      ttlOverride: Math.min(MAX_CACHE_SECONDS, secondsLeft),
    };
  } catch (err) {
    console.warn("AppSync authorization refused:", err && err.message);
    return { isAuthorized: false };
  }
};
