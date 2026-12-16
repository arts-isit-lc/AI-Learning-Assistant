const { SQSClient, SendMessageCommand } = require("@aws-sdk/client-sqs");
const { initializeConnection } = require("./lib.js");
const { instructorHasCourseAccess } = require("./accessControl.js");
const { normalizeEmail } = require("./emails.js");

const sqsClient = new SQSClient({ region: process.env.AWS_REGION });
const { SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT } = process.env;
let sqlConnection = global.sqlConnection;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,X-Amz-Date,Authorization,X-Api-Key",
  "Access-Control-Allow-Methods": "OPTIONS,POST",
};

const respond = (statusCode, body) => ({
  statusCode,
  headers: CORS_HEADERS,
  body: JSON.stringify(body),
});

/**
 * POST /instructor/course_messages — queue a chat-log export for a course.
 *
 * The export holds every student message in the course, so the caller must
 * currently teach it. The instructor authorizer only proves "is an instructor",
 * so this checks the course enrolment (and the admin access toggle) itself. The
 * export is written under the caller's own email (the authorizer's, never one
 * from the body), so it can only be downloaded by the instructor who asked.
 */
exports.handler = async (event) => {
  try {
    // Lower case, as stored (security review L9).
    const callerEmail = normalizeEmail(event.requestContext?.authorizer?.email);
    if (!callerEmail) {
      return respond(401, { error: "Unauthorized" });
    }

    const { instructor_email, course_id, request_id } = JSON.parse(event.body || "{}");

    if (!course_id || !request_id) {
      return respond(400, { error: "Missing instructor_email, course_id, or request_id" });
    }

    // The body still carries instructor_email for older clients; it must be the
    // caller's own address.
    if (instructor_email && normalizeEmail(instructor_email) !== callerEmail) {
      return respond(403, { error: "Forbidden" });
    }

    // Initialize database connection if not already established
    if (!sqlConnection) {
      await initializeConnection(SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT);
      sqlConnection = global.sqlConnection;
    }

    if (!(await instructorHasCourseAccess(sqlConnection, callerEmail, course_id))) {
      return respond(403, { error: "Forbidden: you do not teach this course" });
    }

    // Insert the record into the chatlogs_notifications table
    console.log("Inserting record into the chatlogs_notifications table with completion status FALSE");
    await sqlConnection`
      INSERT INTO "chatlogs_notifications" ("course_id", "instructor_email", "request_id", "completion")
      VALUES (${course_id}, ${callerEmail}, ${request_id}, false)
      ON CONFLICT DO NOTHING;
    `;

    // Prepare the SQS message
    const params = {
      QueueUrl: process.env.SQS_QUEUE_URL,
      MessageBody: JSON.stringify({ instructor_email: callerEmail, course_id, request_id }),
      MessageGroupId: course_id, // FIFO requires group ID
      MessageDeduplicationId: `${callerEmail}-${course_id}-${request_id}`, // Deduplication ID
    };

    // Send the message to SQS
    console.log("Sending message to SQS");
    await sqsClient.send(new SendMessageCommand(params));
    console.log("Message sent to SQS");

    return respond(200, { message: "Job submitted and notification logged successfully" });
  } catch (error) {
    console.error("Error processing SQS function:", error);
    return respond(500, { error: "Internal Server Error" });
  }
};
