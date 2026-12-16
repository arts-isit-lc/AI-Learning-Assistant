/**
 * Access-control helpers for the student and instructor Lambdas.
 *
 * These are pure with respect to the database: each takes the `sqlConn` tagged
 * template as its first argument and performs a single scoped SELECT. Keeping
 * them dependency-free (no AWS SDK / no direct connection setup) makes the
 * authorization logic unit-testable in isolation with a mock `sqlConn`.
 *
 * The caller MUST pass the identity proven by the authorizer
 * (`event.requestContext.authorizer.email`) — never an email taken from a query
 * string — so a caller cannot impersonate another user.
 *
 * Inactive courses (security review M1). Setting a course Inactive
 * (Courses.course_student_access = FALSE) cuts its students off: every student
 * check below requires the course to be Active, unless the caller's enrolment
 * is an instructor's whose access an admin hasn't switched off, so instructors
 * can still preview the student view while they build the course. The chatbot
 * (chatbot_v2/src/main.py) and deleteLastMessage apply the same condition in
 * their own SQL; keep the three in step.
 */

/**
 * Verify the student is enrolled in the course that owns the given module.
 *
 * The join chain (Enrolments → Users → Course_Concepts → Course_Modules)
 * prevents mixed-parameter attacks where course_id and module_id belong to
 * different courses.
 *
 * @returns {Promise<string|null>} the enrolment_id if enrolled, else null.
 */
async function verifyStudentAccess(sqlConn, email, courseId, moduleId) {
  const result = await sqlConn`
    SELECT e.enrolment_id
    FROM "Enrolments" e
    JOIN "Users" u ON u.user_id = e.user_id
    JOIN "Courses" c ON c.course_id = e.course_id
    JOIN "Course_Concepts" cc ON cc.course_id = e.course_id
    JOIN "Course_Modules" cm ON cm.concept_id = cc.concept_id
    WHERE u.user_email = ${email}
      AND cm.module_id = ${moduleId}
      AND e.course_id = ${courseId}
      AND cm.status = 'active'
      AND (c.course_student_access = TRUE
           OR (e.enrolment_type = 'instructor' AND e.access_enabled IS NOT FALSE))
    LIMIT 1;
  `;
  return result.length > 0 ? result[0].enrolment_id : null;
}

/**
 * Verify the caller owns the given session.
 *
 * Ownership chain: Sessions → Student_Modules → Enrolments → Users. A session
 * belongs to exactly one student (via the enrolment behind its student_module),
 * so this returns true only when the authenticated caller is that student.
 * Guards every per-session read/mutation (get_messages, session name updates)
 * against IDOR by session_id.
 *
 * @returns {Promise<boolean>} true if the caller owns the session.
 */
async function verifyStudentOwnsSession(sqlConn, email, sessionId) {
  const result = await sqlConn`
    SELECT 1
    FROM "Sessions" s
    JOIN "Student_Modules" sm ON sm.student_module_id = s.student_module_id
    JOIN "Enrolments" e ON e.enrolment_id = sm.enrolment_id
    JOIN "Users" u ON u.user_id = e.user_id
    JOIN "Courses" c ON c.course_id = e.course_id
    WHERE s.session_id = ${sessionId}
      AND u.user_email = ${email}
      AND (c.course_student_access = TRUE
           OR (e.enrolment_type = 'instructor' AND e.access_enabled IS NOT FALSE))
    LIMIT 1;
  `;
  return result.length > 0;
}

/**
 * Verify the caller may use the course as a student: they're enrolled and the
 * course is Active (or they're one of its instructors, previewing). Guards the
 * student routes that take a course_id but no session or file.
 *
 * @returns {Promise<boolean>}
 */
async function studentCanUseCourse(sqlConn, email, courseId) {
  const result = await sqlConn`
    SELECT 1
    FROM "Enrolments" e
    JOIN "Users" u ON u.user_id = e.user_id
    JOIN "Courses" c ON c.course_id = e.course_id
    WHERE u.user_email = ${email}
      AND e.course_id = ${courseId}
      AND (c.course_student_access = TRUE
           OR (e.enrolment_type = 'instructor' AND e.access_enabled IS NOT FALSE))
    LIMIT 1;
  `;
  return result.length > 0;
}

/**
 * Verify the caller currently teaches the course: they hold an instructor
 * enrolment AND an admin has not switched that enrolment's access off (OCELIA
 * track B4 — Enrolments.access_enabled). `IS NOT FALSE` treats a legacy NULL as
 * access-granted (the column is NOT NULL DEFAULT true, so this is only
 * belt-and-suspenders).
 *
 * Single source of truth for instructor course access in the Node Lambdas
 * (instructorFunction's central guard, sqsFunction's chat-log export). The
 * Python instructor Lambdas apply the same rule via the instructor_access layer.
 *
 * @returns {Promise<boolean>} true if the caller may act on the course.
 */
async function instructorHasCourseAccess(sqlConn, email, courseId) {
  const rows = await sqlConn`
    SELECT 1
    FROM "Enrolments" e
    JOIN "Users" u ON u.user_id = e.user_id
    WHERE u.user_email = ${email}
      AND e.course_id = ${courseId}
      AND e.enrolment_type = 'instructor'
      AND e.access_enabled IS NOT FALSE
    LIMIT 1;
  `;
  return rows.length > 0;
}

module.exports = {
  verifyStudentAccess,
  verifyStudentOwnsSession,
  studentCanUseCourse,
  instructorHasCourseAccess,
};
