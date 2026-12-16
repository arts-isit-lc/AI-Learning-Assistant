/**
 * Emails are compared in lower case everywhere (security review L9).
 *
 * The user pool is case-sensitive (signInCaseSensitive can't change on an
 * existing pool), so a token's email keeps whatever case the user typed at
 * sign-up, while "Users".user_email is matched exactly. Alice@ubc.ca and
 * alice@ubc.ca could be two rows, and an admin elevating one wouldn't affect the
 * other. The authorizers now pass a lower-case email, the initializer
 * lower-cases stored addresses, and the Lambdas lower-case every email they're
 * given before comparing or querying.
 */

/** Trimmed, lower-case form of an email (empty string when absent). */
function normalizeEmail(value) {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * Lower-case, in place, every query-string parameter whose name ends in
 * "email" (email, user_email, student_email, instructor_email).
 */
function normalizeEmailParams(event) {
  const query = event && event.queryStringParameters;
  if (!query) return;
  for (const key of Object.keys(query)) {
    if (/email$/i.test(key) && typeof query[key] === "string") {
      query[key] = normalizeEmail(query[key]);
    }
  }
}

module.exports = { normalizeEmail, normalizeEmailParams };
