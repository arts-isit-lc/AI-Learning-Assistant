/**
 * COPY of lambda/lib/inputLimits.js: the admin Lambda ships from its own folder
 * and can't require ../lib. test/input-limits.test.ts fails if the two differ
 * outside this note.
 *
 * Length limits for user-supplied text (security review L10).
 *
 * Nothing capped these before: names, session titles and prompts went to the
 * database and into model prompts at any size (chat messages were capped only by
 * the WAF's 8 KB body rule). The limits sit above what the UI already enforces
 * (course prompt 1,000, module names 100, chat 2,096), so no current flow is
 * refused; they only stop oversized requests made outside the app.
 *
 * Checked centrally in each handler: a request whose query string or JSON body
 * carries a listed field over its limit gets a 400 before any route runs.
 */

const NAME_MAX = 200;
const FILE_NAME_MAX = 255;
const PROMPT_MAX = 10000;
const DESCRIPTION_MAX = 5000;
const QUERY_VALUE_MAX = 500;
const LIST_MAX_ITEMS = 50;

// Query-string fields that hold a human-written name; every other query value
// (ids, emails, flags, codes, search text) gets QUERY_VALUE_MAX.
const QUERY_LIMITS = {
  course_name: NAME_MAX,
  course_department: NAME_MAX,
  course_number: NAME_MAX,
  term: NAME_MAX,
  section: NAME_MAX,
  module_name: NAME_MAX,
  concept_name: NAME_MAX,
  session_name: NAME_MAX,
  filename: FILE_NAME_MAX,
  file_name: FILE_NAME_MAX,
};

// JSON body fields. key_topics is a list of short names.
const BODY_LIMITS = {
  concept_name: NAME_MAX,
  module_name: NAME_MAX,
  session_name: NAME_MAX,
  module_prompt: PROMPT_MAX,
  prompt: PROMPT_MAX,
  system_prompt: PROMPT_MAX,
  metadata: DESCRIPTION_MAX,
};

function tooLong(value, max) {
  return typeof value === "string" && value.length > max;
}

/**
 * Name of the first field over its limit, or null.
 * @param {object} event API Gateway proxy event
 * @returns {string|null}
 */
function oversizedField(event) {
  const query = (event && event.queryStringParameters) || {};
  for (const [key, value] of Object.entries(query)) {
    if (tooLong(value, QUERY_LIMITS[key] ?? QUERY_VALUE_MAX)) return key;
  }

  let body;
  try {
    body = event && event.body ? JSON.parse(event.body) : null;
  } catch {
    return null; // malformed JSON is the route's own 400
  }
  if (!body || typeof body !== "object") return null;

  for (const [key, max] of Object.entries(BODY_LIMITS)) {
    if (tooLong(body[key], max)) return key;
  }
  const topics = body.key_topics;
  if (Array.isArray(topics)) {
    if (topics.length > LIST_MAX_ITEMS) return "key_topics";
    if (topics.some((t) => tooLong(t, NAME_MAX))) return "key_topics";
  }
  return null;
}

module.exports = {
  oversizedField,
  NAME_MAX,
  FILE_NAME_MAX,
  PROMPT_MAX,
  DESCRIPTION_MAX,
  QUERY_VALUE_MAX,
  LIST_MAX_ITEMS,
};
