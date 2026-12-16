/**
 * Student Lambda — Route index:
 *   POST   /student/create_user
 *   POST   /student/session_start
 *   GET    /student/get_user_roles
 *   GET    /student/get_name
 *   GET    /student/course
 *   GET    /student/course_page
 *   GET    /student/module
 *   GET    /student/module_progress
 *   GET    /student/course_progress
 *   GET    /student/progress_summary
 *   POST   /student/create_session
 *   DELETE /student/delete_session
 *   GET    /student/get_messages
 *   POST   /student/enroll_student
 *   GET    /session/messages
 *   PUT    /student/update_session_name
 *   POST   /student/update_module_score
 *   GET    /student/files
 *   GET    /student/file_url
 *   GET    /student/figure_url
 */
const { initializeConnection } = require("./lib.js");
const {
  verifyStudentAccess,
  verifyStudentOwnsSession,
  studentCanUseCourse,
} = require("./accessControl.js");
const { parseUserAgent, getHeaderCaseInsensitive } = require("./userAgent.js");
const { S3Client, GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { downloadOverrides } = require("./downloadOverrides.js");
const { oversizedField } = require("./inputLimits.js");
const { normalizeEmail, normalizeEmailParams } = require("./emails.js");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, BatchGetCommand } = require("@aws-sdk/lib-dynamodb");

let { SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT, BUCKET, REGION, SESSION_STATE_TABLE } = process.env;

const s3Client = new S3Client({ region: REGION });
// DynamoDB document client for reading chatbot_v2 session state (course_progress).
// Region resolves from the ambient AWS_REGION the Lambda runtime provides.
const ddbDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// ─── course_progress aggregation helpers ──────────────────────────────────
// Bounded batch read for the debug course-progress view.
const COURSE_PROGRESS_MAX_SESSIONS = 200;
// Orderings mirrored from chatbot_v2 state_machine.py (ConceptLevel / Stage).
const CONCEPT_LEVEL_ORDER = ["introduced", "discussed", "demonstrated", "mastery"];
const STAGE_ORDER = ["prior_knowledge", "comprehension", "application", "mastery"];

/**
 * Summarize a module's chatbot_v2 SessionState items into a derived view.
 *
 * READ-ONLY MIRROR of state_machine.py::calculate_mastery_profile /
 * calculate_coverage (+ the level/stage orderings). The Python implementation
 * remains the single source of truth for mastery; this is a convenience summary
 * for the course-progress debug view. Concept progress is SUMMED across the
 * module's sessions (never overwritten).
 *
 * Socratic hint escalation is also surfaced here for the debug view:
 * hint_count_total (cumulative hint turns across sessions — the reliable count),
 * hint_level_max (highest CURRENT hint_level across sessions; hint_level resets
 * to 0 on stage advancement, so this is a coarse indicator, not a true peak),
 * and last_mode (the mode of the most recently accessed session that has one).
 * hint_level/hint_count/last_mode are read straight from the persisted
 * SessionState items; last_mode is only present because chatbot_v2 now persists it.
 */
function summarizeModuleSessions(sessions) {
  const conceptMastery = {};
  const discussed = new Set();
  const demonstrated = new Set();
  let stageIdx = 0;
  let engagementMax = 0;
  let interactionsTotal = 0;
  let moduleConcepts = [];
  let hintCountTotal = 0;
  let hintLevelMax = 0;
  let lastMode = "";

  for (const s of sessions) {
    const si = STAGE_ORDER.indexOf(s.stage);
    if (si > stageIdx) stageIdx = si;

    const eng = parseFloat(s.engagement_score);
    if (!Number.isNaN(eng) && eng > engagementMax) engagementMax = eng;

    interactionsTotal += Number(s.interactions) || 0;

    hintCountTotal += Number(s.hint_count) || 0;
    const hl = Number(s.hint_level) || 0;
    if (hl > hintLevelMax) hintLevelMax = hl;
    // sessions arrive ordered by last_accessed asc, so the final non-empty
    // last_mode is the most recently accessed session's mode.
    if (s.last_mode) lastMode = s.last_mode;

    for (const c of s.concepts_discussed || []) discussed.add(c);
    for (const c of s.concepts_demonstrated || []) demonstrated.add(c);

    if (Array.isArray(s.module_concepts) && s.module_concepts.length > moduleConcepts.length) {
      moduleConcepts = s.module_concepts;
    }

    const cp = s.concept_progress || {};
    for (const concept of Object.keys(cp)) {
      const prog = cp[concept] || {};
      const acc = conceptMastery[concept] || {
        exposures: 0,
        demonstrations: 0,
        level: "introduced",
      };
      acc.exposures += Number(prog.exposures) || 0;
      acc.demonstrations += Number(prog.demonstrations) || 0;
      const li = CONCEPT_LEVEL_ORDER.indexOf(prog.level);
      if (li > CONCEPT_LEVEL_ORDER.indexOf(acc.level)) {
        acc.level = CONCEPT_LEVEL_ORDER[li];
      }
      conceptMastery[concept] = acc;
    }
  }

  for (const concept of Object.keys(conceptMastery)) {
    const acc = conceptMastery[concept];
    acc.mastery_ratio = acc.exposures > 0 ? acc.demonstrations / acc.exposures : 0;
  }

  return {
    stage_max: STAGE_ORDER[stageIdx],
    engagement_max: engagementMax,
    interactions_total: interactionsTotal,
    coverage: moduleConcepts.length > 0 ? discussed.size / moduleConcepts.length : 0,
    concepts_demonstrated: Array.from(demonstrated),
    concept_mastery: conceptMastery,
    hint_count_total: hintCountTotal,
    hint_level_max: hintLevelMax,
    last_mode: lastMode,
  };
}

/**
 * Batch-read chatbot_v2 SessionState items (READ-ONLY) for the given
 * session_ids. Callers pass ONLY ids from a query scoped to the caller, so this
 * can't read someone else's state. 100 keys per BatchGet (the DynamoDB limit);
 * unprocessed keys are retried, up to 4 attempts per batch. A missing item is a
 * session that never persisted state (normal). Throws on a hard failure.
 *
 * @param {string[]} sessionIds
 * @param {string[]} [attributes] optional projection (attribute names)
 * @returns {Promise<Record<string, object>>} items keyed by session_id
 */
async function batchGetSessionStates(sessionIds, attributes) {
  const bySession = {};
  const projection = attributes
    ? {
        ProjectionExpression: attributes.map((_, i) => `#a${i}`).join(", "),
        ExpressionAttributeNames: Object.fromEntries(attributes.map((a, i) => [`#a${i}`, a])),
      }
    : {};
  for (let i = 0; i < sessionIds.length; i += 100) {
    let keys = sessionIds.slice(i, i + 100).map((id) => ({ session_id: id }));
    let attempts = 0;
    while (keys.length > 0 && attempts < 4) {
      const ddbResp = await ddbDocClient.send(
        new BatchGetCommand({
          RequestItems: { [SESSION_STATE_TABLE]: { Keys: keys, ...projection } },
        })
      );
      const items = (ddbResp.Responses && ddbResp.Responses[SESSION_STATE_TABLE]) || [];
      for (const item of items) {
        bySession[item.session_id] = item;
      }
      const unprocessed = ddbResp.UnprocessedKeys && ddbResp.UnprocessedKeys[SESSION_STATE_TABLE];
      keys = unprocessed && unprocessed.Keys ? unprocessed.Keys : [];
      attempts += 1;
    }
  }
  return bySession;
}

// Most sessions read when verifying a module completion claim.
const MODULE_SCORE_MAX_SESSIONS = 100;

// Student routes that take a course_id. Before any of them runs, the caller must
// be enrolled in that course and the course must be Active (an instructor
// enrolment passes, for preview). Setting a course Inactive used to only hide it
// from the course list (security review M1). Routes that resolve the course from
// a session, file or figure apply the same rule in accessControl.js.
const STUDENT_COURSE_SCOPED_ROUTES = new Set([
  "GET /student/course_page",
  "GET /student/course_progress",
  "GET /student/module_progress",
  "GET /student/module",
  "POST /student/create_session",
  "DELETE /student/delete_session",
  "POST /student/update_module_score",
  "GET /student/files",
]);

// SQL conneciton from global variable at lib.js
let sqlConnection = global.sqlConnection;

exports.handler = async (event) => {
  const startedAt = Date.now();
  // OPT-1: Read email from authorizer context instead of calling Cognito AdminGetUser
  // Emails compare in lower case (security review L9): normalize the query
  // string's email parameters and the authorizer's email before the identity
  // guard below compares them.
  normalizeEmailParams(event);
  const userEmailAttribute = normalizeEmail(event.requestContext.authorizer.email);
  // Check for query string parameters

  const queryStringParams = event.queryStringParameters || {};
  const queryEmail = queryStringParams.email;
  const studentEmail = queryStringParams.student_email;
  const userEmail = queryStringParams.user_email;

  const isUnauthorized =
    (queryEmail && queryEmail !== userEmailAttribute) ||
    (studentEmail && studentEmail !== userEmailAttribute) ||
    (userEmail && userEmail !== userEmailAttribute);

  if (isUnauthorized) {
    return {
      statusCode: 401,
      headers: {
        "Access-Control-Allow-Headers":
          "Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "*",
      },
      body: JSON.stringify({ error: "Unauthorized" }),
    };
  }

  const response = {
    statusCode: 200,
    headers: {
      "Access-Control-Allow-Headers":
        "Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "*",
    },
    body: "",
  };

  // Security review L10: refuse oversized text before any route runs.
  const oversized = oversizedField(event);
  if (oversized) {
    response.statusCode = 400;
    response.body = JSON.stringify({ error: `${oversized} is too long` });
    return response;
  }

  // Initialize the database connection if not already initialized
  if (!sqlConnection) {
    await initializeConnection(SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT);
    sqlConnection = global.sqlConnection;
  }

  // Function to format student full names (lowercase and spaces replaced with "_")
  const formatNames = (name) => {
    return name.toLowerCase().replace(/\s+/g, "_");
  };

  let data;
  try {
    const pathData = event.httpMethod + " " + event.resource;

    const scopedCourseId = event.queryStringParameters?.course_id;
    if (STUDENT_COURSE_SCOPED_ROUTES.has(pathData) && scopedCourseId) {
      if (!(await studentCanUseCourse(sqlConnection, userEmailAttribute, scopedCourseId))) {
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Access denied." });
        return response;
      }
    }

    switch (pathData) {
      case "POST /student/create_user":
        if (event.queryStringParameters) {
          const {
            user_email,
            username,
            first_name,
            last_name,
            preferred_name,
          } = event.queryStringParameters;

          try {
            // Check if the user already exists
            const existingUser = await sqlConnection`
                SELECT * FROM "Users"
                WHERE user_email = ${user_email};
            `;

            if (existingUser.length > 0) {
              // Update the existing user's information
              const updatedUser = await sqlConnection`
                    UPDATE "Users"
                    SET
                        username = ${username},
                        first_name = ${first_name},
                        last_name = ${last_name},
                        preferred_name = ${preferred_name},
                        last_sign_in = CURRENT_TIMESTAMP,
                        time_account_created = CURRENT_TIMESTAMP
                    WHERE user_email = ${user_email}
                    RETURNING *;
                `;
              response.body = JSON.stringify(updatedUser[0]);
            } else {
              // Insert a new user with 'student' role
              const newUser = await sqlConnection`
                    INSERT INTO "Users" (user_email, username, first_name, last_name, preferred_name, time_account_created, roles, last_sign_in)
                    VALUES (${user_email}, ${username}, ${first_name}, ${last_name}, ${preferred_name}, CURRENT_TIMESTAMP, ARRAY['student'], CURRENT_TIMESTAMP)
                    RETURNING *;
                `;
              response.body = JSON.stringify(newUser[0]);
            }
          } catch (err) {
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "User data is required" });
        }
        break;
      case "POST /student/session_start": {
        // Device/OS/browser analytics: record ONE 'login' engagement row per
        // browser session (the frontend fires this once per session). The client
        // sends no parameters — the identity comes from the authorizer (never a
        // query string, so a caller cannot log a session for someone else) and
        // the device buckets are parsed server-side from the User-Agent header
        // (coarse family/type only; see userAgent.js). Best-effort: analytics
        // must never disrupt a sign-in, so unexpected failures are logged and
        // swallowed rather than surfaced as a 5xx.
        try {
          if (!userEmailAttribute) {
            response.statusCode = 401;
            response.body = JSON.stringify({ error: "Unauthorized" });
            break;
          }

          const { device_type, os_name, browser_name } = parseUserAgent(
            getHeaderCaseInsensitive(event, "user-agent")
          );

          // Resolve the caller; an unknown user is a no-op success (a login can
          // race ahead of the Users row in rare cases — never error on it).
          const sessionUser = await sqlConnection`
                SELECT user_id FROM "Users" WHERE user_email = ${userEmailAttribute};
            `;

          if (sessionUser.length > 0) {
            await sqlConnection`
                  INSERT INTO "User_Engagement_Log"
                    (log_id, user_id, course_id, module_id, enrolment_id, timestamp, engagement_type, device_type, os_name, browser_name)
                  VALUES
                    (uuid_generate_v4(), ${sessionUser[0].user_id}, null, null, null, CURRENT_TIMESTAMP, 'login', ${device_type}, ${os_name}, ${browser_name});
              `;
          }

          response.statusCode = 200;
          response.body = JSON.stringify({ device_type, os_name, browser_name });
        } catch (err) {
          // Best-effort: log for CloudWatch/X-Ray but do not fail the caller.
          console.error("session_start engagement logging failed:", err);
          response.statusCode = 200;
          response.body = JSON.stringify({ ok: false });
        }
        break;
      }
      case "GET /student/get_user_roles":
        if (
          event.queryStringParameters &&
          event.queryStringParameters.user_email
        ) {
          const user_email = event.queryStringParameters.user_email;
          try {
            // Retrieve roles for the user with the provided email
            const userData = await sqlConnection`
                SELECT roles
                FROM "Users"
                WHERE user_email = ${user_email};
              `;
            if (userData.length > 0) {
              response.body = JSON.stringify({ roles: userData[0].roles });
            } else {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "User not found" });
            }
          } catch (err) {
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "User email is required" });
        }
        break;
      case "GET /student/get_name":
        if (
          event.queryStringParameters &&
          event.queryStringParameters.user_email
        ) {
          const user_email = event.queryStringParameters.user_email;
          try {
            // Retrieve roles for the user with the provided email
            const userData = await sqlConnection`
                  SELECT first_name
                  FROM "Users"
                  WHERE user_email = ${user_email};
                `;
            if (userData.length > 0) {
              response.body = JSON.stringify({ name: userData[0].first_name });
            } else {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "User not found" });
            }
          } catch (err) {
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "User email is required" });
        }
        break;
      case "GET /student/course":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.email
        ) {
          const user_email = event.queryStringParameters.email;

          try {
            // Retrieve the user ID using the user_email
            const userResult = await sqlConnection`
                SELECT user_id FROM "Users" WHERE user_email = ${user_email};
              `;

            if (userResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "User not found" });
              break;
            }

            const user_id = userResult[0].user_id;

            // Query to get courses for the user, each with the list of
            // instructors teaching it (name + email) for the course-details
            // header. The correlated subquery mirrors GET /admin/courseInstructors
            // (Enrolments -> Users, instructor enrolments only) and COALESCEs to
            // an empty array so `instructors` is always present. term/section
            // come free with "Courses".*.
            const data = await sqlConnection`
                SELECT "Courses".*,
                  COALESCE((
                    SELECT json_agg(
                      json_build_object(
                        'first_name', u.first_name,
                        'last_name', u.last_name,
                        'user_email', u.user_email
                      ) ORDER BY u.last_name ASC, u.first_name ASC
                    )
                    FROM "Enrolments" ie
                    JOIN "Users" u ON ie.user_id = u.user_id
                    WHERE ie.course_id = "Courses".course_id
                      AND ie.enrolment_type = 'instructor'
                  ), '[]'::json) AS instructors
                FROM "Enrolments"
                JOIN "Courses" ON "Courses".course_id = "Enrolments".course_id
                WHERE "Enrolments".user_id = ${user_id}
                AND "Courses".course_student_access = TRUE
                ORDER BY "Courses".course_name, "Courses".course_id;
              `;
            response.body = JSON.stringify(data);
          } catch (err) {
            response.statusCode = 500;
            console.error(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = "Invalid value";
        }
        break;
      case "GET /student/progress_summary":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.email
        ) {
          const summaryEmail = event.queryStringParameters.email;

          try {
            const userResult = await sqlConnection`
                SELECT user_id FROM "Users" WHERE user_email = ${summaryEmail};
              `;

            if (userResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "User not found" });
              break;
            }

            const userId = userResult[0].user_id;

            // Per-course completion for the student's accessible enrolled
            // courses, aggregated in ONE query (the home grid renders many cards
            // — no per-card round trip). A concept counts complete when its
            // active modules average a score of 100 (mirrors the course page /
            // Learning Journey definition). Courses hidden from students
            // (course_student_access = FALSE) are excluded, matching
            // GET /student/course.
            const summaryRows = await sqlConnection`
                WITH concept_scores AS (
                  SELECT
                    cc.course_id,
                    cc.concept_id,
                    AVG(COALESCE(sm.module_score, 0)) AS avg_score
                  FROM "Enrolments" e
                  JOIN "Courses" co ON co.course_id = e.course_id
                  JOIN "Course_Concepts" cc ON cc.course_id = e.course_id
                  JOIN "Course_Modules" cm
                    ON cm.concept_id = cc.concept_id
                   AND cm.status = 'active'
                  LEFT JOIN "Student_Modules" sm
                    ON sm.course_module_id = cm.module_id
                   AND sm.enrolment_id = e.enrolment_id
                  WHERE e.user_id = ${userId}
                    AND co.course_student_access = TRUE
                  GROUP BY cc.course_id, cc.concept_id
                )
                SELECT
                  course_id,
                  COUNT(*)::int AS total,
                  COUNT(*) FILTER (WHERE avg_score = 100)::int AS completed
                FROM concept_scores
                GROUP BY course_id;
              `;

            const summary = summaryRows.map((r) => {
              const total = Number(r.total) || 0;
              const completed = Number(r.completed) || 0;
              return {
                course_id: r.course_id,
                total,
                completed,
                percent: total > 0 ? Math.round((completed / total) * 100) : 0,
              };
            });

            response.body = JSON.stringify(summary);
          } catch (err) {
            response.statusCode = 500;
            console.error(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = "Invalid value";
        }
        break;
      case "GET /student/course_page":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.email &&
          event.queryStringParameters.course_id
        ) {
          const studentEmail = event.queryStringParameters.email;
          const courseId = event.queryStringParameters.course_id;

          try {
            // Retrieve the user ID using the user_email
            const userResult = await sqlConnection`
                SELECT user_id FROM "Users" WHERE user_email = ${studentEmail};
              `;

            if (userResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "User not found" });
              break;
            }

            const userId = userResult[0].user_id;

            data = await sqlConnection`
                WITH StudentEnrollment AS (
                  SELECT 
                    "Enrolments".enrolment_id
                  FROM 
                    "Enrolments"
                  WHERE 
                    "Enrolments".user_id = ${userId}
                    AND "Enrolments".course_id = ${courseId}
                  LIMIT 1
                )
                SELECT
                  "Course_Concepts".concept_id,
                  "Course_Concepts".concept_name,
                  "Course_Concepts".concept_number,
                  "Course_Modules".module_id,
                  "Course_Modules".module_name,
                  "Course_Modules".module_number,
                  "Student_Modules".student_module_id,
                  "Student_Modules".module_score,
                  "Student_Modules".last_accessed,
                  "Student_Modules".module_context_embedding,
                  StudentEnrollment.enrolment_id
                FROM
                  "Course_Concepts"
                JOIN
                  "Course_Modules" ON "Course_Modules".concept_id = "Course_Concepts".concept_id
                LEFT JOIN
                  "Student_Modules" ON "Student_Modules".course_module_id = "Course_Modules".module_id
                JOIN
                  StudentEnrollment ON "Student_Modules".enrolment_id = StudentEnrollment.enrolment_id
                WHERE
                  "Course_Concepts".course_id = ${courseId}
                  AND "Course_Modules".status = 'active'
                ORDER BY
                  "Course_Concepts".concept_number ASC,
                  "Course_Modules".module_number ASC;
              `;

            // OPT-7: Fixed — use user_id (not user_email) and enrolment_id from CTE
            const enrolmentId = data[0]?.enrolment_id;

            if (enrolmentId) {
              await sqlConnection`
                  INSERT INTO "User_Engagement_Log" (log_id, user_id, course_id, module_id, enrolment_id, timestamp, engagement_type)
                  VALUES (uuid_generate_v4(), ${userId}, ${courseId}, null, ${enrolmentId}, CURRENT_TIMESTAMP, 'course access');
                `;
            }

            response.body = JSON.stringify(data);
          } catch (err) {
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = "Invalid value";
        }
        break;
      case "GET /student/course_progress":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.email &&
          event.queryStringParameters.course_id
        ) {
          const studentEmail = event.queryStringParameters.email;
          const courseId = event.queryStringParameters.course_id;

          try {
            // Resolve the user first (matches the sibling routes' convention).
            const userResult = await sqlConnection`
                SELECT user_id FROM "Users" WHERE user_email = ${studentEmail};
              `;

            if (userResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "User not found" });
              break;
            }

            const userId = userResult[0].user_id;

            // One course-scoped, READ-ONLY join: every active module + its sessions.
            // Enrolment is enforced by the INNER JOIN on "Enrolments"; the course is
            // reached via concept (Course_Modules has no course_id), so the join to
            // "Course_Concepts" supplies both concept_name and the course guard. The
            // LEFT JOIN on "Sessions" keeps modules with zero chat sessions.
            const rows = await sqlConnection`
                SELECT
                  cm.module_id, cm.module_name, cm.module_number, cm.generated_topics,
                  cc.concept_name,
                  sm.student_module_id, sm.module_score, sm.last_accessed,
                  s.session_id, s.session_name
                FROM "Enrolments" e
                JOIN "Student_Modules" sm ON sm.enrolment_id = e.enrolment_id
                JOIN "Course_Modules"  cm ON cm.module_id    = sm.course_module_id
                JOIN "Course_Concepts" cc ON cc.concept_id   = cm.concept_id
                LEFT JOIN "Sessions"   s  ON s.student_module_id = sm.student_module_id
                WHERE e.user_id = ${userId}
                  AND e.course_id = ${courseId}
                  AND cc.course_id = ${courseId}
                  AND cm.status = 'active'
                ORDER BY cm.module_number, s.last_accessed;
              `;

            if (rows.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "No course progress found" });
              break;
            }

            // Group rows by module; collect the (capped) set of session_ids to read.
            const moduleOrder = [];
            const moduleById = {};
            const sessionIds = [];
            let totalSessions = 0;

            for (const row of rows) {
              if (!moduleById[row.module_id]) {
                moduleById[row.module_id] = {
                  module_id: row.module_id,
                  module_name: row.module_name,
                  module_number: row.module_number,
                  concept_name: row.concept_name,
                  module_score: row.module_score,
                  last_accessed: row.last_accessed,
                  status:
                    row.module_score === 100
                      ? "complete"
                      : row.last_accessed
                      ? "in_progress"
                      : "incomplete",
                  topics: row.generated_topics,
                  session_count: 0,
                  sessionIds: [],
                };
                moduleOrder.push(row.module_id);
              }

              if (row.session_id) {
                const m = moduleById[row.module_id];
                m.session_count += 1;
                m.sessionIds.push(row.session_id);
                totalSessions += 1;
                if (sessionIds.length < COURSE_PROGRESS_MAX_SESSIONS) {
                  sessionIds.push(row.session_id);
                }
              }
            }

            const truncated = totalSessions > sessionIds.length;

            // Batch-read session state from DynamoDB (READ-ONLY, keyed ONLY by the
            // session_ids the scoped join returned — no IDOR). A missing item is a
            // session that never persisted state (normal); only a hard failure sets
            // state_read_error and degrades to the Postgres-only structure.
            let stateBySession = {};
            let stateReadError = false;

            if (SESSION_STATE_TABLE && sessionIds.length > 0) {
              try {
                stateBySession = await batchGetSessionStates(sessionIds);
              } catch (ddbErr) {
                console.error("course_progress DynamoDB read failed:", ddbErr);
                stateReadError = true;
              }
            }

            // Assemble modules + derived_summary; count returned sessions.
            let returnedSessions = 0;
            const modules = moduleOrder.map((moduleId) => {
              const m = moduleById[moduleId];
              const sessions = [];
              for (const sid of m.sessionIds) {
                const item = stateBySession[sid];
                if (item) {
                  sessions.push(item);
                  returnedSessions += 1;
                }
              }
              return {
                module_id: m.module_id,
                module_name: m.module_name,
                module_number: m.module_number,
                concept_name: m.concept_name,
                module_score: m.module_score,
                last_accessed: m.last_accessed,
                status: m.status,
                topics: m.topics,
                session_count: m.session_count,
                missing_sessions: m.session_count - sessions.length,
                sessions,
                derived_summary: summarizeModuleSessions(sessions),
              };
            });

            const modulesComplete = modules.filter(
              (m) => m.module_score === 100
            ).length;
            const averageModuleScore = modules.length
              ? Math.round(
                  modules.reduce((acc, m) => acc + (m.module_score || 0), 0) /
                    modules.length
                )
              : 0;

            response.body = JSON.stringify({
              course_id: courseId,
              email: studentEmail,
              generated_at: new Date().toISOString(),
              truncated,
              summary: {
                modules_total: modules.length,
                modules_complete: modulesComplete,
                average_module_score: averageModuleScore,
                requested_sessions: sessionIds.length,
                returned_sessions: returnedSessions,
                missing_sessions: sessionIds.length - returnedSessions,
                state_read_error: stateReadError,
              },
              modules,
            });
          } catch (err) {
            console.error(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Invalid value" });
        }
        break;
      case "GET /student/module_progress":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.email &&
          event.queryStringParameters.course_id &&
          event.queryStringParameters.module_id
        ) {
          const studentEmail = event.queryStringParameters.email;
          const courseId = event.queryStringParameters.course_id;
          const moduleId = event.queryStringParameters.module_id;

          try {
            // Resolve the user first (matches the sibling routes' convention).
            const userResult = await sqlConnection`
                SELECT user_id FROM "Users" WHERE user_email = ${studentEmail};
              `;

            if (userResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "User not found" });
              break;
            }

            const userId = userResult[0].user_id;

            // Single course-scoped, READ-ONLY query. Enrolment is enforced by the
            // INNER JOIN on "Enrolments" (a module from another course, an
            // inactive module, or a non-enrolled student all yield no row -> 404).
            // The LEFT JOIN on "Student_Modules" lets an enrolled student with no
            // progress row yet still return the module (null score/last_accessed,
            // which the UI renders as "Incomplete"). module_context_embedding is
            // intentionally excluded (heavy, unused here); no writes are performed.
            //
            // generated_topics is the module's topic/concept vocabulary (same
            // column main.py::_load_module_concepts loads). It gives the list of
            // topics for the module; NOTE it does NOT carry per-topic mastery for
            // the student — that lives in the chatbot_v2 per-session SessionState
            // (DynamoDB), not in this table. May be JSON-string/double-encoded.
            data = await sqlConnection`
                SELECT
                  "Course_Modules".module_id,
                  "Course_Modules".module_name,
                  "Course_Modules".module_number,
                  "Course_Modules".generated_topics,
                  "Course_Concepts".concept_id,
                  "Course_Concepts".concept_name,
                  "Student_Modules".student_module_id,
                  "Student_Modules".module_score,
                  "Student_Modules".last_accessed
                FROM "Course_Modules"
                JOIN "Course_Concepts"
                  ON "Course_Modules".concept_id = "Course_Concepts".concept_id
                JOIN "Enrolments"
                  ON "Enrolments".course_id = "Course_Concepts".course_id
                  AND "Enrolments".user_id = ${userId}
                LEFT JOIN "Student_Modules"
                  ON "Student_Modules".course_module_id = "Course_Modules".module_id
                  AND "Student_Modules".enrolment_id = "Enrolments".enrolment_id
                WHERE "Course_Modules".module_id = ${moduleId}
                  AND "Course_Concepts".course_id = ${courseId}
                  AND "Course_Modules".status = 'active'
                LIMIT 1;
              `;

            if (data.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "Module progress not found" });
              break;
            }

            response.body = JSON.stringify(data[0]);
          } catch (err) {
            console.error(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Invalid value" });
        }
        break;
      case "GET /student/module":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.email &&
          event.queryStringParameters.course_id &&
          event.queryStringParameters.module_id
        ) {
          const moduleId = event.queryStringParameters.module_id;
          const studentEmail = event.queryStringParameters.email;
          const courseId = event.queryStringParameters.course_id;

          try {
            // Step 1: Get the user ID using the student_email
            const userResult = await sqlConnection`
                  SELECT user_id
                  FROM "Users"
                  WHERE user_email = ${studentEmail}
                  LIMIT 1;
              `;

            if (userResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Student not found.",
              });
              break;
            }

            const userId = userResult[0].user_id;

            // Step 2: Get the student_module_id for the specific student and module
            const studentModuleData = await sqlConnection`
                  SELECT student_module_id
                  FROM "Student_Modules"
                  WHERE course_module_id = ${moduleId}
                    AND enrolment_id = (
                      SELECT enrolment_id
                      FROM "Enrolments"
                      WHERE user_id = ${userId} AND course_id = ${courseId}
                    )
              `;

            const studentModuleId = studentModuleData[0]?.student_module_id;

            if (!studentModuleId) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Student module not found",
              });
              break;
            }

            // Step 3: Update the last accessed timestamp for the Student_Modules entry
            await sqlConnection`
                  UPDATE "Student_Modules"
                  SET last_accessed = CURRENT_TIMESTAMP
                  WHERE student_module_id = ${studentModuleId};
              `;

            // Step 4: Retrieve session data specific to the student's module
            const data = await sqlConnection`
                  SELECT "Sessions".*
                  FROM "Sessions"
                  WHERE student_module_id = ${studentModuleId}
                  ORDER BY "Sessions".last_accessed, "Sessions".session_id;
              `;

            // Step 5: Get enrolment ID for the log entry
            const enrolmentData = await sqlConnection`
                  SELECT "Enrolments".enrolment_id
                  FROM "Enrolments"
                  WHERE user_id = ${userId} AND course_id = ${courseId};
              `;

            const enrolmentId = enrolmentData[0]?.enrolment_id;

            // Step 6: Insert into User_Engagement_Log using user_id
            await sqlConnection`
                  INSERT INTO "User_Engagement_Log" (log_id, user_id, course_id, module_id, enrolment_id, timestamp, engagement_type)
                  VALUES (
                    uuid_generate_v4(),
                    ${userId},
                    ${courseId},
                    ${moduleId},
                    ${enrolmentId},
                    CURRENT_TIMESTAMP,
                    'module access'
                  )
              `;

            response.body = JSON.stringify(data);
          } catch (err) {
            console.error(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Invalid value" });
        }
        break;
      case "POST /student/create_session":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.module_id &&
          event.queryStringParameters.email &&
          event.queryStringParameters.course_id &&
          event.queryStringParameters.session_name
        ) {
          const moduleId = event.queryStringParameters.module_id;
          const studentEmail = event.queryStringParameters.email;
          const courseId = event.queryStringParameters.course_id;
          const sessionName = event.queryStringParameters.session_name;

          try {
            // Step 1: Get the user ID using the student_email
            const userResult = await sqlConnection`
                  SELECT user_id
                  FROM "Users"
                  WHERE user_email = ${studentEmail}
                  LIMIT 1;
              `;

            if (userResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Student not found.",
              });
              break;
            }

            const userId = userResult[0].user_id;

            // Step 2: Get the student_module_id for the specific student and module
            const studentModuleData = await sqlConnection`
                  SELECT student_module_id
                  FROM "Student_Modules"
                  WHERE course_module_id = ${moduleId}
                    AND enrolment_id = (
                      SELECT enrolment_id
                      FROM "Enrolments"
                      WHERE user_id = ${userId} AND course_id = ${courseId}
                    )
              `;

            const studentModuleId = studentModuleData[0]?.student_module_id;

            if (!studentModuleId) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Student module not found",
              });
              break;
            }

            // Step 3: Update last_accessed for the Student_Module entry
            await sqlConnection`
                  UPDATE "Student_Modules"
                  SET last_accessed = CURRENT_TIMESTAMP
                  WHERE student_module_id = ${studentModuleId}
              `;

            // Step 4: Insert a new session with the session_name
            const sessionData = await sqlConnection`
                  INSERT INTO "Sessions" (session_id, student_module_id, session_name, session_context_embeddings, last_accessed)
                  VALUES (
                    uuid_generate_v4(),
                    ${studentModuleId},
                    ${sessionName},
                    ARRAY[]::float[],
                    CURRENT_TIMESTAMP
                  )
                  RETURNING *;
              `;

            // Step 5: Insert an entry into the User_Engagement_Log using user_id
            const enrolmentData = await sqlConnection`
                  SELECT enrolment_id
                  FROM "Enrolments"
                  WHERE user_id = ${userId} AND course_id = ${courseId}
                `;

            const enrolmentId = enrolmentData[0]?.enrolment_id;

            if (enrolmentId) {
              await sqlConnection`
                    INSERT INTO "User_Engagement_Log" (log_id, user_id, course_id, module_id, enrolment_id, timestamp, engagement_type)
                    VALUES (
                      uuid_generate_v4(),
                      ${userId},
                      ${courseId},
                      ${moduleId},
                      ${enrolmentId},
                      CURRENT_TIMESTAMP,
                      'session creation'
                    )
                  `;
            }

            response.body = JSON.stringify(sessionData);
          } catch (err) {
            response.statusCode = 500;
            console.error(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "Invalid value",
          });
        }
        break;
      case "DELETE /student/delete_session":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.session_id &&
          event.queryStringParameters.email &&
          event.queryStringParameters.course_id &&
          event.queryStringParameters.module_id
        ) {
          const sessionId = event.queryStringParameters.session_id;
          const studentEmail = event.queryStringParameters.email;
          const courseId = event.queryStringParameters.course_id;
          const moduleId = event.queryStringParameters.module_id;

          try {
            // The session must be the caller's own before anything is touched
            // (IDOR guard by session_id, same as get_messages and
            // update_session_name). Without it any signed-in user could delete
            // another student's session.
            const ownsSession = await verifyStudentOwnsSession(
              sqlConnection,
              userEmailAttribute,
              sessionId
            );
            if (!ownsSession) {
              response.statusCode = 403;
              response.body = JSON.stringify({ error: "Access denied." });
              break;
            }

            // Step 1: Get the user ID using the student_email
            const userResult = await sqlConnection`
                  SELECT user_id
                  FROM "Users"
                  WHERE user_email = ${studentEmail}
                  LIMIT 1;
              `;

            if (userResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "Student not found." });
              break;
            }

            const userId = userResult[0].user_id;

            // Step 2: Update last_accessed for the corresponding Student_Module entry
            await sqlConnection`
                  UPDATE "Student_Modules"
                  SET last_accessed = CURRENT_TIMESTAMP
                  WHERE student_module_id = (
                    SELECT student_module_id
                    FROM "Sessions"
                    WHERE session_id = ${sessionId}
                  );
              `;

            // Step 3: Delete the session and get the result
            const deleteResult = await sqlConnection`
                  DELETE FROM "Sessions"
                  WHERE session_id = ${sessionId}
                  RETURNING *;
              `;

            // Step 4: Get the enrolment ID using user_id
            const enrolmentData = await sqlConnection`
                  SELECT "Enrolments".enrolment_id
                  FROM "Enrolments"
                  WHERE user_id = ${userId} AND course_id = ${courseId};
              `;

            // Check if enrolmentData is defined and has rows
            if (!enrolmentData || !enrolmentData.length) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "Enrolment not found" });
              break;
            }

            const enrolmentId = enrolmentData[0]?.enrolment_id;

            // Step 5: Insert an entry into the User_Engagement_Log if enrolment exists
            if (enrolmentId) {
              await sqlConnection`
                    INSERT INTO "User_Engagement_Log" (log_id, user_id, course_id, module_id, enrolment_id, timestamp, engagement_type)
                    VALUES (uuid_generate_v4(), ${userId}, ${courseId}, ${moduleId}, ${enrolmentId}, CURRENT_TIMESTAMP, 'session deletion');
                `;
            }

            response.body = JSON.stringify({ success: "Session deleted" });
          } catch (err) {
            response.statusCode = 500;
            console.error(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "session_id, email, course_id, and module_id are required",
          });
        }
        break;
      case "GET /student/get_messages":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.session_id
        ) {
          try {
            const sessionId = event.queryStringParameters.session_id;

            // H2: verify the caller owns this session before returning its
            // messages. The student authorizer only proves "is a student", not
            // "owns this session" — without this any student could read any
            // session's full history by session_id (IDOR).
            const ownsSession = await verifyStudentOwnsSession(
              sqlConnection,
              userEmailAttribute,
              sessionId
            );
            if (!ownsSession) {
              response.statusCode = 403;
              response.body = JSON.stringify({ error: "Access denied." });
              break;
            }

            // Query to get all messages in the given session, sorted by time_sent in ascending order (oldest to newest)
            const data = await sqlConnection`
                      SELECT *
                      FROM "Messages"
                      WHERE session_id = ${sessionId}
                      ORDER BY time_sent ASC;
                  `;

            // L7: an owned session with no messages is a valid empty result, not
            // an error. Return 200 [] so the client renders an empty chat rather
            // than treating a 404 as a failure and clearing state.
            response.statusCode = 200;
            response.body = JSON.stringify(data);
          } catch (err) {
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "session_id is required" });
        }
        break;
      // NOTE: POST /student/create_message and POST /student/create_ai_message
      // have been removed — V2 chatbot Lambda now handles message persistence
      // as the single write authority (DynamoDB canonical + RDS projection).
      case "POST /student/enroll_student":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.student_email &&
          event.queryStringParameters.course_access_code
        ) {
          const { student_email, course_access_code } =
            event.queryStringParameters;

          try {
            // Step 1: Retrieve the user ID using the student_email
            const userResult = await sqlConnection`
                  SELECT user_id
                  FROM "Users"
                  WHERE user_email = ${student_email}
                  LIMIT 1;
              `;

            if (userResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Student not found.",
              });
              break;
            }

            const user_id = userResult[0].user_id;

            // Step 2: Retrieve the course_id using the access code
            const courseResult = await sqlConnection`
                  SELECT course_id
                  FROM "Courses"
                  WHERE course_access_code = ${course_access_code}
                  AND course_student_access = TRUE
                  LIMIT 1;
              `;

            if (courseResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Invalid course access code or course not available.",
              });
              break;
            }

            const course_id = courseResult[0].course_id;

            // Step 3: Insert enrollment into Enrolments table
            const enrollmentResult = await sqlConnection`
                  INSERT INTO "Enrolments" (enrolment_id, user_id, course_id, enrolment_type, time_enroled)
                  VALUES (uuid_generate_v4(), ${user_id}, ${course_id}, 'student', CURRENT_TIMESTAMP)
                  ON CONFLICT (course_id, user_id) DO NOTHING
                  RETURNING enrolment_id;
              `;

            const enrolment_id = enrollmentResult[0]?.enrolment_id;

            // ON CONFLICT (course_id, user_id) DO NOTHING returns no row when the
            // student is already enrolled. Surface that as a 409 so the join modal
            // can tell the student they've already joined, instead of silently
            // reporting success.
            if (!enrolment_id) {
              response.statusCode = 409;
              response.body = JSON.stringify({
                error: "You have already joined this course.",
              });
              break;
            }

            // Step 4: Retrieve all module IDs for the course
            const modulesResult = await sqlConnection`
                  SELECT module_id
                  FROM "Course_Modules"
                  WHERE concept_id IN (
                      SELECT concept_id
                      FROM "Course_Concepts"
                      WHERE course_id = ${course_id}
                  );
              `;

            // Step 5: Insert a record into Student_Modules for each module
            const studentModuleInsertions = modulesResult.map((module) => {
              return sqlConnection`
                    INSERT INTO "Student_Modules" (student_module_id, course_module_id, enrolment_id, module_score, last_accessed, module_context_embedding)
                    VALUES (uuid_generate_v4(), ${module.module_id}, ${enrolment_id}, 0, NULL, NULL);
                `;
            });

            // Execute all insertions
            await Promise.all(studentModuleInsertions);

            response.statusCode = 201; // Set status to 201 on successful enrollment
            response.body = JSON.stringify({
              message: "Student enrolled and modules created successfully.",
            });
          } catch (err) {
            response.statusCode = 500;
            console.error(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error:
              "student_email and course_access_code query parameters are required",
          });
        }
        break;
      case "GET /session/messages":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.session_id
        ) {
          try {
            const sessionId = event.queryStringParameters.session_id;

            // H2: verify the caller owns this session before returning messages (IDOR guard).
            const ownsSession = await verifyStudentOwnsSession(
              sqlConnection,
              userEmailAttribute,
              sessionId
            );
            if (!ownsSession) {
              response.statusCode = 403;
              response.body = JSON.stringify({ error: "Access denied." });
              break;
            }

            // Fetch all messages in the specified session
            const messages = await sqlConnection`
                      SELECT *
                      FROM "Messages"
                      WHERE "session_id" = ${sessionId}
                      ORDER BY "time_sent" ASC;
                  `;

            response.body = JSON.stringify(messages);
          } catch (err) {
            console.log(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "session_id query parameter is required",
          });
        }
        break;
      case "PUT /student/update_session_name":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.session_id &&
          event.body
        ) {
          try {
            const { session_id } = event.queryStringParameters;
            const { session_name } = JSON.parse(event.body);

            // H2: verify the caller owns this session before renaming it (IDOR guard).
            const ownsSession = await verifyStudentOwnsSession(
              sqlConnection,
              userEmailAttribute,
              session_id
            );
            if (!ownsSession) {
              response.statusCode = 403;
              response.body = JSON.stringify({ error: "Access denied." });
              break;
            }

            // Update the session name
            const updateResult = await sqlConnection`
                UPDATE "Sessions"
                SET session_name = ${session_name}
                WHERE session_id = ${session_id}
                RETURNING *;
              `;

            if (updateResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "Session not found" });
              break;
            }

            response.statusCode = 200;
            response.body = JSON.stringify(updateResult[0]);
          } catch (err) {
            console.error(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Invalid value" });
        }
        break;
      case "POST /student/update_module_score":
        // Marks a module complete (score 100) for the caller. The browser relays
        // the chatbot's llm_verdict here, so the verdict itself can't be trusted:
        // a student could send llm_verdict=true for any module. A claim of
        // completion is accepted only if the chatbot recorded it, i.e. one of the
        // caller's own sessions for this module has module_complete = true in the
        // SessionState the chatbot saves BEFORE it streams the verdict. Scores
        // only ever go up (0 -> 100); a false verdict changes nothing.
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.module_id &&
          event.queryStringParameters.student_email &&
          event.queryStringParameters.course_id
        ) {
          try {
            const moduleId = event.queryStringParameters.module_id;
            const studentEmail = event.queryStringParameters.student_email;
            const courseId = event.queryStringParameters.course_id;
            const claimsComplete = event.queryStringParameters.llm_verdict === "true";

            // Retrieve user_id from the Users table
            const userData = await sqlConnection`
                SELECT user_id
                FROM "Users"
                WHERE user_email = ${studentEmail}
              `;

            const userId = userData[0]?.user_id;

            if (!userId) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "User not found",
              });
              break;
            }

            // Get the student_module_id for the specific student and module using user_id
            const studentModuleData = await sqlConnection`
                SELECT student_module_id, module_score
                FROM "Student_Modules"
                WHERE course_module_id = ${moduleId}
                  AND enrolment_id = (
                    SELECT enrolment_id
                    FROM "Enrolments"
                    WHERE user_id = ${userId} AND course_id = ${courseId}
                  )
              `;

            const studentModuleId = studentModuleData[0]?.student_module_id;
            const currentScore = studentModuleData[0]?.module_score;

            if (!studentModuleId) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Student module not found",
              });
              break;
            }

            // Nothing to do: already complete, or the turn didn't claim completion.
            // (This route is called after every chat turn, so skip DynamoDB here.)
            if (currentScore === 100 || !claimsComplete) {
              response.statusCode = 200;
              response.body = JSON.stringify({
                message: "No changes made.",
              });
              break;
            }

            if (!SESSION_STATE_TABLE) {
              console.error("update_module_score: SESSION_STATE_TABLE is not configured; cannot verify completion");
              response.statusCode = 503;
              response.body = JSON.stringify({ error: "Service temporarily unavailable" });
              break;
            }

            // The caller's own sessions for this module (scoped by studentModuleId,
            // which came from the caller's enrolment), most recent first.
            const sessionRows = await sqlConnection`
                SELECT session_id
                FROM "Sessions"
                WHERE student_module_id = ${studentModuleId}
                ORDER BY last_accessed DESC NULLS LAST
                LIMIT ${MODULE_SCORE_MAX_SESSIONS}
              `;
            const sessionIds = sessionRows.map((r) => r.session_id);

            let recordedComplete = false;
            if (sessionIds.length > 0) {
              try {
                const states = await batchGetSessionStates(sessionIds, [
                  "session_id",
                  "module_complete",
                ]);
                recordedComplete = Object.values(states).some(
                  (item) => item.module_complete === true
                );
              } catch (ddbErr) {
                console.error("update_module_score: session state read failed:", ddbErr);
                response.statusCode = 503;
                response.body = JSON.stringify({ error: "Service temporarily unavailable" });
                break;
              }
            }

            if (!recordedComplete) {
              console.warn(
                "update_module_score: completion claimed but not recorded by the chatbot",
                { moduleId, courseId }
              );
              response.statusCode = 200;
              response.body = JSON.stringify({
                message: "No changes made. Completion is not recorded for this module.",
              });
              break;
            }

            await sqlConnection`
                UPDATE "Student_Modules"
                SET module_score = 100
                WHERE student_module_id = ${studentModuleId}
              `;

            response.statusCode = 200;
            response.body = JSON.stringify({
              message: "Module score updated successfully.",
            });
          } catch (err) {
            console.log(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "Invalid query parameters.",
          });
        }
        break;
      case "GET /student/files":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.course_id &&
          event.queryStringParameters.module_id
        ) {
          const courseId = event.queryStringParameters.course_id;
          const moduleId = event.queryStringParameters.module_id;

          try {
            // Verify student is enrolled in the course that owns this module
            const enrolmentId = await verifyStudentAccess(
              sqlConnection,
              userEmailAttribute,
              courseId,
              moduleId
            );

            if (!enrolmentId) {
              response.statusCode = 403;
              response.body = JSON.stringify({
                error: "Access denied. Student is not enrolled in this course.",
              });
              break;
            }

            // List the module's own files UNION the files it references from
            // other modules (cross-module-file-referencing). Referenced files
            // live under a DIFFERENT module's Module_Files row, so we resolve
            // them by joining Module_File_References.referenced_file_id back to
            // Module_Files to recover filename/filetype/time_uploaded. Mirrors
            // the allowed_file_ids union the chatbot_v2 retrieval path uses, so
            // the "Module materials" list matches what answers are grounded in.
            // UNION (not UNION ALL) dedupes if a file is both owned + referenced.
            const files = await sqlConnection`
              SELECT file_id, filename, filetype, time_uploaded
              FROM "Module_Files"
              WHERE module_id = ${moduleId}
              UNION
              SELECT mf.file_id, mf.filename, mf.filetype, mf.time_uploaded
              FROM "Module_File_References" mfr
              JOIN "Module_Files" mf ON mf.file_id = mfr.referenced_file_id
              WHERE mfr.source_module_id = ${moduleId}
              ORDER BY time_uploaded DESC;
            `;

            response.body = JSON.stringify(files);
          } catch (err) {
            console.error(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "course_id and module_id are required",
          });
        }
        break;
      case "GET /student/file_url":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.file_id
        ) {
          const fileId = event.queryStringParameters.file_id;

          try {
            // Look up the file record by file_id
            const fileResult = await sqlConnection`
              SELECT file_id, module_id, filepath, s3_bucket_reference, filename, filetype
              FROM "Module_Files"
              WHERE file_id = ${fileId}
              LIMIT 1;
            `;

            if (fileResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "File not found" });
              break;
            }

            const fileRecord = fileResult[0];

            // Resolve course_id from the file's module_id
            const courseResult = await sqlConnection`
              SELECT cc.course_id
              FROM "Course_Modules" cm
              JOIN "Course_Concepts" cc ON cc.concept_id = cm.concept_id
              WHERE cm.module_id = ${fileRecord.module_id}
              LIMIT 1;
            `;

            if (courseResult.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "Course not found for this file" });
              break;
            }

            const courseId = courseResult[0].course_id;

            // Verify student is enrolled in the course that owns this file's module
            const enrolmentId = await verifyStudentAccess(
              sqlConnection,
              userEmailAttribute,
              courseId,
              fileRecord.module_id
            );

            if (!enrolmentId) {
              response.statusCode = 403;
              response.body = JSON.stringify({
                error: "Access denied. Student is not enrolled in this course.",
              });
              break;
            }

            // Use the canonical stored filepath (written at upload time). With the
            // UUID-keyed convention the S3 key cannot be reliably reconstructed from
            // the filename, so a missing filepath is a hard error rather than a
            // silent 404 against a wrong key.
            if (!fileRecord.filepath) {
              console.error("Module_Files.filepath missing for file_id:", fileId);
              response.statusCode = 500;
              response.body = JSON.stringify({
                error: "File is not available (missing storage path). Please re-upload.",
              });
              break;
            }
            const s3Key = fileRecord.filepath;
            // HTML and other active documents download instead of rendering
            // as a live page at the bucket's address.
            const command = new GetObjectCommand({
              Bucket: BUCKET,
              Key: s3Key,
              ...downloadOverrides(s3Key, {
                downloadName: fileRecord.filename && fileRecord.filetype
                  ? `${fileRecord.filename}.${fileRecord.filetype}`
                  : undefined,
                fileType: fileRecord.filetype,
              }),
            });
            const presignedurl = await getSignedUrl(s3Client, command, {
              expiresIn: 3600,
            });

            response.body = JSON.stringify({ presignedurl });
          } catch (err) {
            console.error(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "file_id is required",
          });
        }
        break;
      case "GET /student/figure_url":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.figure_id
        ) {
          const figureId = event.queryStringParameters.figure_id;

          try {
            // Strategy 1: Look up by retrieval_id or figure_id in metadata
            let figureRecord = null;
            let metadata = {};

            const figureResult = await sqlConnection`
              SELECT retrieval_id, element_type, metadata
              FROM retrieval_units
              WHERE retrieval_id = ${figureId}
                 OR metadata->>'figure_id' = ${figureId}
              LIMIT 1;
            `;

            if (figureResult.length > 0) {
              figureRecord = figureResult[0];
              metadata = typeof figureRecord.metadata === "string"
                ? JSON.parse(figureRecord.metadata)
                : figureRecord.metadata || {};
            }

            // Strategy 2: Look up by image_s3_key (used when figure_id is an S3 key)
            if (!figureRecord && (figureId.startsWith("courses/") || figureId.startsWith("images/") || figureId.startsWith("s3://"))) {
              // Strip s3://bucket-name/ prefix if present
              let lookupKey = figureId;
              if (figureId.startsWith("s3://")) {
                // s3://bucket-name/path → path
                const withoutProtocol = figureId.slice(5); // remove "s3://"
                const slashIndex = withoutProtocol.indexOf("/");
                lookupKey = slashIndex >= 0 ? withoutProtocol.slice(slashIndex + 1) : withoutProtocol;
              }

              const s3KeyResult = await sqlConnection`
                SELECT retrieval_id, element_type, metadata
                FROM retrieval_units
                WHERE metadata->>'image_s3_key' = ${lookupKey}
                   OR metadata->>'image_s3_key' = ${figureId}
                LIMIT 1;
              `;
              if (s3KeyResult.length > 0) {
                figureRecord = s3KeyResult[0];
                metadata = typeof figureRecord.metadata === "string"
                  ? JSON.parse(figureRecord.metadata)
                  : figureRecord.metadata || {};
              }
            }

            if (!figureRecord) {
              // H3: no unauthenticated passthrough. Previously an unresolved
              // figure_id that merely looked like an S3 key (courses/… or
              // images/…) was signed DIRECTLY with no enrollment check, letting
              // any student presign another course's figures (IDOR). A figure_id
              // that does not resolve to a retrieval_units row cannot be
              // authorized, so return 404 instead of signing an arbitrary key.
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "Figure not found" });
              break;
            }

            const imageS3Key = metadata.image_s3_key;
            if (!imageS3Key) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "Figure has no associated image" });
              break;
            }

            // Strip s3://bucket/ prefix from image_s3_key if present
            let resolvedKey = imageS3Key;
            if (imageS3Key.startsWith("s3://")) {
              const withoutProtocol = imageS3Key.slice(5);
              const slashIndex = withoutProtocol.indexOf("/");
              resolvedKey = slashIndex >= 0 ? withoutProtocol.slice(slashIndex + 1) : withoutProtocol;
            }

            // H3: access verification is MANDATORY and fail-closed. Previously
            // the check was skipped when metadata.module_id was absent (or when
            // the course could not be resolved), and the URL was signed anyway.
            // A figure whose owning module/course cannot be verified — and a
            // caller not enrolled in that course — must never be signed.
            const figureModuleId = metadata.module_id;
            if (!figureModuleId) {
              response.statusCode = 403;
              response.body = JSON.stringify({
                error: "Access denied. Figure has no owning module to verify.",
              });
              break;
            }

            const courseResult = await sqlConnection`
              SELECT cc.course_id
              FROM "Course_Modules" cm
              JOIN "Course_Concepts" cc ON cc.concept_id = cm.concept_id
              WHERE cm.module_id = ${figureModuleId}
              LIMIT 1;
            `;

            if (courseResult.length === 0) {
              response.statusCode = 403;
              response.body = JSON.stringify({
                error: "Access denied. Could not resolve the figure's course.",
              });
              break;
            }

            const enrolmentId = await verifyStudentAccess(
              sqlConnection,
              userEmailAttribute,
              courseResult[0].course_id,
              figureModuleId
            );

            if (!enrolmentId) {
              response.statusCode = 403;
              response.body = JSON.stringify({
                error: "Access denied. Student is not enrolled in this course.",
              });
              break;
            }

            // Generate presigned GET URL (1 hour TTL)
            const command = new GetObjectCommand({
              Bucket: BUCKET,
              Key: resolvedKey,
              ...downloadOverrides(resolvedKey),
            });
            const url = await getSignedUrl(s3Client, command, {
              expiresIn: 3600,
            });

            response.body = JSON.stringify({
              url,
              figure_id: metadata.figure_id || figureRecord.retrieval_id,
              caption: metadata.caption || metadata.image_description || null,
              page: metadata.provenance_page_num || null,
            });
          } catch (err) {
            console.error(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "figure_id is required",
          });
        }
        break;
      default:
        throw new Error(`Unsupported route: "${pathData}"`);
    }
  } catch (error) {
    response.statusCode = 400;
    // Never return the error's own text: it can name tables, columns or
    // types (e.g. Postgres "invalid input syntax for type uuid").
    console.error(error);
    response.body = JSON.stringify({ error: "Bad request" });
  }
  // Log the outcome only. Response bodies carry chat transcripts, names,
  // emails, access codes and presigned URLs, so they never reach the logs.
  console.log(JSON.stringify({
    route: `${event.httpMethod} ${event.resource}`,
    statusCode: response.statusCode,
    durationMs: Date.now() - startedAt,
  }));

  return response;
};
