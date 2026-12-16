import { util, extensions } from '@aws-appsync/utils';

/**
 * Subscription.onChatChunk resolver (APPSYNC_JS, NONE data source).
 *
 * Runs when a client subscribes. It adds an enhanced subscription filter so a
 * chunk is delivered only if it is for this session AND its `recipient` is the
 * subscriber's own Cognito sub. The sub comes from the Lambda authorizer
 * (lambda/lib/appsync.js), which verified the subscriber's ID token. The chatbot
 * sets `recipient` to the sub of the user it is answering, after checking that
 * user owns the session. So another signed-in user who knows the session_id
 * receives nothing.
 *
 * Written for the APPSYNC_JS runtime, which supports only part of JavaScript;
 * it avoids optional chaining.
 */
export function request(ctx) {
  return { payload: null };
}

export function response(ctx) {
  const identity = ctx.identity || {};
  const resolverContext = identity.resolverContext || {};
  const userId = resolverContext.userId;
  if (!userId) {
    util.unauthorized();
  }
  extensions.setSubscriptionFilter(
    util.transform.toSubscriptionFilter({
      session_id: { eq: ctx.args.session_id },
      recipient: { eq: userId },
    })
  );
  return null;
}
