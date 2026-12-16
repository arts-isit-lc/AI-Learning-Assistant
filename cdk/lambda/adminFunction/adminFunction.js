/**
 * Admin Lambda — Route index:
 *   GET    /admin/instructors
 *   GET    /admin/courses
 *   POST   /admin/enroll_instructor
 *   POST   /admin/create_course
 *   GET    /admin/courseInstructors
 *   GET    /admin/instructorCourses
 *   POST   /admin/updateCourseAccess
 *   POST   /admin/updateInstructorAccess
 *   POST   /admin/duplicate_course
 *   DELETE /admin/delete_instructor_enrolments
 *   DELETE /admin/delete_course_instructor_enrolments
 *   DELETE /admin/unenroll_instructor
 *   DELETE /admin/delete_course
 *   POST   /admin/elevate_instructor
 *   POST   /admin/lower_instructor
 */
const { initializeConnection } = require("./libadmin.js");
const {
  computeRolesAfterElevation,
  computeRolesAfterDemotion,
} = require("./roleHelpers.js");
const { randomUUID } = require("crypto");
const { oversizedField } = require("./inputLimits.js");
const { S3Client, CopyObjectCommand } = require("@aws-sdk/client-s3");
const {
  isAccessCodeConflict,
  insertWithUniqueAccessCode,
  buildFileKey,
  resolveSourceKey,
  copyWithRetry,
  runWithConcurrency,
  remapReferences,
} = require("./duplicateHelpers.js");

let { SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT, BUCKET, REGION } = process.env;

// Module-level S3 client (reused across warm invocations). Only used by
// duplicate_course to copy raw course files onto the new course's prefix.
const s3Client = new S3Client({ region: REGION });

// SQL conneciton from global variable at libadmin.js
let sqlConnectionTableCreator = global.sqlConnectionTableCreator;

// Shared 409 copy for the course-identity uniqueness rule (course_name +
// course_department + course_number + term + section). Enforced by a pre-check
// SELECT plus the ux_courses_identity unique index (Postgres 23505 backstop) in
// both create_course and duplicate_course.
const COURSE_IDENTITY_CONFLICT_MSG =
  "A course with the same name, code, term, and section already exists.";

exports.handler = async (event) => {
  const startedAt = Date.now();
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

  // Emails compare in lower case (security review L9): the instructor emails
  // admins type are stored and matched lower-case, like the authorizers' email.
  const adminQuery = event.queryStringParameters || {};
  for (const key of Object.keys(adminQuery)) {
    if (/email$/i.test(key) && typeof adminQuery[key] === "string") {
      adminQuery[key] = adminQuery[key].trim().toLowerCase();
    }
  }

  // Security review L10: refuse oversized text before any route runs.
  const oversized = oversizedField(event);
  if (oversized) {
    response.statusCode = 400;
    response.body = JSON.stringify({ error: `${oversized} is too long` });
    return response;
  }

  // Initialize the database connection if not already initialized
  if (!sqlConnectionTableCreator) {
    await initializeConnection(SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT);
    sqlConnectionTableCreator = global.sqlConnectionTableCreator;
  }

  // Function to format student full names (lowercase and spaces replaced with "_")
  const formatNames = (name) => {
    return name.toLowerCase().replace(/\s+/g, "_");
  };

  let data;
  try {
    const pathData = event.httpMethod + " " + event.resource;
    switch (pathData) {
      case "GET /admin/instructors":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.instructor_email
        ) {
          const { instructor_email } = event.queryStringParameters;

          // SQL query to fetch all users who are instructors
          const instructors = await sqlConnectionTableCreator`
                SELECT user_email, first_name, last_name
                FROM "Users"
                WHERE roles @> ARRAY['instructor']::varchar[]
                ORDER BY last_name ASC;
              `;

          response.body = JSON.stringify(instructors);

          // // Insert into User Engagement Log
          // await sqlConnectionTableCreator`
          //       INSERT INTO "User_Engagement_Log" (log_id, user_email, course_id, module_id, enrolment_id, timestamp, engagement_type)
          //       VALUES (uuid_generate_v4(), ${instructor_email}, null, null, null, CURRENT_TIMESTAMP, 'admin_viewed_instructors')
          //     `;
        } else {
          response.statusCode = 400;
          response.body = "instructor_email is required";
        }
        break;
      case "GET /admin/courses":
        try {
          // Query all courses from Courses table
          const courses = await sqlConnectionTableCreator`
                    SELECT *
                    FROM "Courses"
                    ORDER BY course_department ASC, course_number ASC;
                `;

          response.body = JSON.stringify(courses);
        } catch (err) {
          response.statusCode = 500;
          response.body = JSON.stringify({ error: "Internal server error" });
        }
        break;
      case "POST /admin/enroll_instructor":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.course_id &&
          event.queryStringParameters.instructor_email
        ) {
          try {
            const { course_id, instructor_email } = event.queryStringParameters;

            // Retrieve user_id from Users table
            const userResult = await sqlConnectionTableCreator`
                SELECT user_id
                FROM "Users"
                WHERE user_email = ${instructor_email};
              `;

            const user_id = userResult[0]?.user_id;

            if (!user_id) {
              response.statusCode = 400;
              response.body = JSON.stringify({
                error: "Instructor email not found",
              });
              break;
            }

            // Insert enrollment into Enrolments table with current timestamp
            const enrollment = await sqlConnectionTableCreator`
                INSERT INTO "Enrolments" (enrolment_id, course_id, user_id, enrolment_type, time_enroled)
                VALUES (uuid_generate_v4(), ${course_id}, ${user_id}, 'instructor', CURRENT_TIMESTAMP)
                ON CONFLICT (course_id, user_id) 
                DO UPDATE SET 
                    enrolment_id = EXCLUDED.enrolment_id,
                    enrolment_type = EXCLUDED.enrolment_type,
                    time_enroled = EXCLUDED.time_enroled
                RETURNING enrolment_id;
              `;

            const enrolment_id = enrollment[0]?.enrolment_id;

            if (enrolment_id) {
              // Retrieve all module IDs for the course
              const modulesResult = await sqlConnectionTableCreator`
                  SELECT module_id
                  FROM "Course_Modules"
                  WHERE concept_id IN (
                      SELECT concept_id
                      FROM "Course_Concepts"
                      WHERE course_id = ${course_id}
                  );
                `;

              // Insert a record into Student_Modules for each module
              const studentModuleInsertions = modulesResult.map((module) => {
                return sqlConnectionTableCreator`
                    INSERT INTO "Student_Modules" (student_module_id, course_module_id, enrolment_id, module_score, last_accessed, module_context_embedding)
                    VALUES (uuid_generate_v4(), ${module.module_id}, ${enrolment_id}, 0, NULL, NULL);
                  `;
              });

              // Execute all insertions
              await Promise.all(studentModuleInsertions);
            }

            response.body = JSON.stringify({
              message: "Instructor enrolled and modules created successfully.",
            });

            // Optionally insert into User Engagement Log (uncomment if needed)
            // await sqlConnectionTableCreator`
            //   INSERT INTO "User_Engagement_Log" (log_id, user_id, course_id, module_id, enrolment_id, timestamp, engagement_type)
            //   VALUES (uuid_generate_v4(), ${user_id}, ${course_id}, null, ${enrolment_id}, CURRENT_TIMESTAMP, 'enrollment_created');
            // `;
          } catch (err) {
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = "course_id and instructor_email are required";
        }
        break;
      case "POST /admin/create_course":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.course_name &&
          event.queryStringParameters.course_department &&
          event.queryStringParameters.course_number &&
          event.queryStringParameters.course_access_code &&
          event.queryStringParameters.course_student_access &&
          event.queryStringParameters.term &&
          event.body
        ) {
          try {
            console.log("course creation start");
            const {
              course_name,
              course_department,
              course_number,
              course_access_code,
              course_student_access,
              term,
            } = event.queryStringParameters;

            // Optional section label; coerce to null (not undefined) so the pg
            // driver binds SQL NULL. Read OUTSIDE the required-param guard above
            // so it stays optional (mirrors duplicate_course's optional term).
            const section = event.queryStringParameters.section ?? null;

            const { system_prompt } = JSON.parse(event.body);

            // Uniqueness pre-check: reject a course whose identity
            // (name + department + number + term + section) collides with an
            // existing one. Case-insensitive/trimmed with NULL/absent term &
            // section normalized to '' — mirrors the ux_courses_identity index so
            // the friendly 409 fires before the INSERT (the index is the race
            // backstop, mapped to 409 in the catch below).
            const identityClash = await sqlConnectionTableCreator`
                  SELECT course_id FROM "Courses"
                  WHERE lower(btrim(course_name)) = lower(btrim(${course_name}))
                    AND lower(btrim(course_department)) = lower(btrim(${course_department}))
                    AND course_number = ${course_number}
                    AND lower(btrim(coalesce(term, ''))) = lower(btrim(coalesce(${term}, '')))
                    AND lower(btrim(coalesce(section, ''))) = lower(btrim(coalesce(${section}, '')))
                  LIMIT 1;
              `;
            if (identityClash.length > 0) {
              response.statusCode = 409;
              response.body = JSON.stringify({ error: COURSE_IDENTITY_CONFLICT_MSG });
              break;
            }

            // Insert new course into Courses table. The access code carries a
            // uniqueness guarantee (ux_courses_access_code): on the vanishingly
            // rare collision with an existing course's code, regenerate a fresh
            // code server-side and retry rather than failing the request.
            const newCourse = await insertWithUniqueAccessCode(
              (accessCode) => sqlConnectionTableCreator`
                  INSERT INTO "Courses" (
                      course_id,
                      course_name,
                      course_department,
                      course_number,
                      course_access_code,
                      course_student_access,
                      term,
                      section,
                      system_prompt
                  )
                  VALUES (
                      uuid_generate_v4(),
                      ${course_name},
                      ${course_department},
                      ${course_number},
                      ${accessCode},
                      ${course_student_access.toLowerCase() === "true"},
                      ${term},
                      ${section},
                      ${system_prompt}
                  )
                  RETURNING *;
              `,
              course_access_code
            );

            response.body = JSON.stringify(newCourse[0]);
          } catch (err) {
            // 23505 = unique_violation. The ux_courses_identity index (race
            // backstop for the pre-check above) -> 409; an exhausted-retry
            // access-code collision falls through to the 500 below (it should
            // never happen given the keyspace).
            if (err.code === "23505" && !isAccessCodeConflict(err)) {
              response.statusCode = 409;
              response.body = JSON.stringify({ error: COURSE_IDENTITY_CONFLICT_MSG });
            } else {
              response.statusCode = 500;
              console.log(err);
              response.body = JSON.stringify({ error: "Internal server error" });
            }
          }
        } else {
          response.statusCode = 400;
          response.body = "Missing required parameters";
        }
        break;
      case "POST /admin/duplicate_course":
        // Duplicate a course (backend track B2). Clones the Courses row (with the
        // provided, editable fields + the source's llm_model_id), the
        // Course_Concepts -> Course_Modules outline, each active module's
        // uploaded files (S3 CopyObject onto the new course prefix + a new
        // Module_Files row), and the cross-module Module_File_References. It does
        // NOT copy pgvector embeddings / IR artifacts (re-ingestion regenerates
        // them from the copied raw object), nor enrolments, sessions, or student
        // progress. Only 'active' modules are cloned (skips 'draft'/'deleting').
        // jsonb columns are copied via INSERT ... SELECT so they never round-trip
        // through JS. File copies are best-effort (3 attempts each, bounded
        // concurrency); files that still fail are skipped and reported in the
        // response's file_copy summary.
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.source_course_id &&
          event.queryStringParameters.course_name &&
          event.queryStringParameters.course_department &&
          event.queryStringParameters.course_number &&
          event.queryStringParameters.course_access_code &&
          event.queryStringParameters.course_student_access &&
          event.body
        ) {
          try {
            const {
              source_course_id,
              course_name,
              course_department,
              course_number,
              course_access_code,
              course_student_access,
            } = event.queryStringParameters;

            // Optional: an edited term overrides the source term; when omitted
            // (e.g. the course-detail Duplicate dialog) the COALESCE below keeps
            // the source course's term. Coerce to null (not undefined) so the pg
            // driver binds SQL NULL rather than throwing.
            const term = event.queryStringParameters.term ?? null;

            // Optional section — same COALESCE-with-source semantics as term:
            // an edited section overrides the source's; omitting it keeps the
            // source course's section. null (not undefined) so the pg driver binds
            // SQL NULL. Uniqueness (name+dept+number+term+section) is enforced by
            // the ux_courses_identity index; a collision surfaces as 23505 -> 409
            // in the catch below.
            const section = event.queryStringParameters.section ?? null;

            const { system_prompt } = JSON.parse(event.body);

            // 1. Create the new course. INSERT ... SELECT copies llm_model_id
            //    from the source without a round-trip and yields no row when the
            //    source course_id doesn't exist (-> 404). The access code carries
            //    a uniqueness guarantee (ux_courses_access_code): on the
            //    vanishingly rare collision with an existing code, regenerate and
            //    retry. An identity collision (ux_courses_identity) is NOT retried
            //    here — it rethrows to the catch below as a 409.
            const newCourse = await insertWithUniqueAccessCode(
              (accessCode) => sqlConnectionTableCreator`
                INSERT INTO "Courses" (
                    course_id,
                    course_name,
                    course_department,
                    course_number,
                    course_access_code,
                    course_student_access,
                    term,
                    section,
                    system_prompt,
                    llm_model_id
                )
                SELECT
                    uuid_generate_v4(),
                    ${course_name},
                    ${course_department},
                    ${course_number},
                    ${accessCode},
                    ${course_student_access.toLowerCase() === "true"},
                    COALESCE(${term}, term),
                    COALESCE(${section}, section),
                    ${system_prompt},
                    llm_model_id
                FROM "Courses"
                WHERE course_id = ${source_course_id}
                RETURNING *;
              `,
              course_access_code
            );

            if (newCourse.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Source course not found",
              });
              break;
            }

            const newCourseId = newCourse[0].course_id;

            // 2. Clone the concept -> module outline. Each source concept gets a
            //    fresh id; its active modules are copied under the new concept.
            //    Modules are inserted one at a time (rather than a single bulk
            //    INSERT ... SELECT) so we can capture the source -> new module_id
            //    mapping that the file copy + reference remap below depend on.
            //    Each insert is still an INSERT ... SELECT for one module, so the
            //    jsonb columns (key_topics, generated_topics) never round-trip
            //    through JS.
            const concepts = await sqlConnectionTableCreator`
                SELECT concept_id, concept_name, concept_number
                FROM "Course_Concepts"
                WHERE course_id = ${source_course_id};
              `;

            // source module_id -> new module_id, across the whole course.
            const moduleMap = new Map();

            for (const concept of concepts) {
              const newConcept = await sqlConnectionTableCreator`
                  INSERT INTO "Course_Concepts" (concept_id, course_id, concept_name, concept_number)
                  VALUES (uuid_generate_v4(), ${newCourseId}, ${concept.concept_name}, ${concept.concept_number})
                  RETURNING concept_id;
                `;
              const newConceptId = newConcept[0].concept_id;

              const sourceModules = await sqlConnectionTableCreator`
                  SELECT module_id
                  FROM "Course_Modules"
                  WHERE concept_id = ${concept.concept_id} AND status = 'active';
                `;

              for (const mod of sourceModules) {
                const newModule = await sqlConnectionTableCreator`
                    INSERT INTO "Course_Modules" (
                        module_id, concept_id, module_name, module_number,
                        module_prompt, key_topics, generated_topics,
                        status, created_at, updated_at
                    )
                    SELECT
                        uuid_generate_v4(), ${newConceptId}, module_name, module_number,
                        module_prompt, key_topics, generated_topics,
                        'active', NOW(), NOW()
                    FROM "Course_Modules"
                    WHERE module_id = ${mod.module_id}
                    RETURNING module_id;
                  `;
                moduleMap.set(mod.module_id, newModule[0].module_id);
              }
            }

            // 3. Copy each active module's uploaded files. For every Module_Files
            //    row we mint a fresh file_id, CopyObject the raw S3 object onto
            //    the new course/module prefix (which re-fires the ingestion event
            //    for the new file_id), then INSERT ... SELECT the Module_Files row
            //    (metadata jsonb copied in-SQL). Copies run with bounded
            //    concurrency and up to 3 attempts each; a file that still fails is
            //    skipped (best-effort) and reported. Only the raw object is
            //    copied — embeddings / IR artifacts / retrieval_units are
            //    regenerated by re-ingestion, so no derived state is hand-copied.
            const sourceModuleIds = [...moduleMap.keys()];
            const sourceFiles = sourceModuleIds.length
              ? await sqlConnectionTableCreator`
                  SELECT file_id, module_id, filetype, filepath, filename
                  FROM "Module_Files"
                  WHERE module_id = ANY(${sourceModuleIds}::uuid[]);
                `
              : [];

            // source file_id -> new file_id (successfully copied files only).
            const fileMap = new Map();
            const failedFiles = [];

            await runWithConcurrency(sourceFiles, async (file) => {
              const newModuleId = moduleMap.get(file.module_id);
              if (!newModuleId) return; // defensive: every file's module is mapped
              const newFileId = randomUUID();
              const sourceKey = resolveSourceKey(file, source_course_id);
              const destKey = buildFileKey(
                newCourseId,
                newModuleId,
                newFileId,
                file.filetype
              );

              try {
                await copyWithRetry(() =>
                  s3Client.send(
                    new CopyObjectCommand({
                      Bucket: BUCKET,
                      CopySource: encodeURI(`${BUCKET}/${sourceKey}`),
                      Key: destKey,
                    })
                  )
                );
              } catch (err) {
                console.log("duplicate_course: file copy failed after retries", {
                  source_file_id: file.file_id,
                  source_key: sourceKey,
                  error: err?.message,
                });
                failedFiles.push({
                  file_id: file.file_id,
                  filename: file.filename,
                  filetype: file.filetype,
                });
                return;
              }

              // Copy succeeded -> persist the row pointing at the new object.
              // processing_status='pending' so the UI shows the ingestion
              // spinner; the copy's S3 event drives re-ingestion, which fills
              // content_hash / chunk_count / embeddings for the new file_id.
              await sqlConnectionTableCreator`
                  INSERT INTO "Module_Files" (
                      file_id, module_id, filetype, s3_bucket_reference, filepath,
                      filename, time_uploaded, metadata, processing_status
                  )
                  SELECT
                      ${newFileId}, ${newModuleId}, filetype, s3_bucket_reference,
                      ${destKey}, filename, NOW(), metadata, 'pending'
                  FROM "Module_Files"
                  WHERE file_id = ${file.file_id};
                `;
              fileMap.set(file.file_id, newFileId);
            });

            // 4. Duplicate cross-module file references, remapping both endpoints
            //    onto the new course. References whose target file was not copied
            //    (points outside this course, or its copy failed) are skipped and
            //    logged (see remapReferences).
            let referencesCopied = 0;
            if (sourceModuleIds.length) {
              const refRows = await sqlConnectionTableCreator`
                  SELECT source_module_id, referenced_file_id
                  FROM "Module_File_References"
                  WHERE source_module_id = ANY(${sourceModuleIds}::uuid[]);
                `;
              const { mapped, skipped } = remapReferences(refRows, moduleMap, fileMap);
              if (skipped.length) {
                console.log("duplicate_course: skipped unmappable file references", {
                  count: skipped.length,
                });
              }
              if (mapped.length) {
                await Promise.all(
                  mapped.map(
                    (ref) => sqlConnectionTableCreator`
                        INSERT INTO "Module_File_References" (source_module_id, referenced_file_id)
                        VALUES (${ref.source_module_id}, ${ref.referenced_file_id});
                      `
                  )
                );
              }
              referencesCopied = mapped.length;
            }

            // Return the new course row plus a best-effort file-copy summary so
            // the UI can surface a non-blocking note when some files failed.
            response.body = JSON.stringify({
              ...newCourse[0],
              file_copy: {
                copied: fileMap.size,
                failed: failedFiles,
                references_copied: referencesCopied,
              },
            });
          } catch (err) {
            // 23505 = unique_violation on ux_courses_identity: the duplicate's
            // resolved identity (name+dept+number + COALESCEd term/section) already
            // exists. The failed INSERT...SELECT writes no row, so no partial clone.
            // An access-code 23505 is retried inside insertWithUniqueAccessCode;
            // only an exhausted-retry collision reaches here, and it falls through
            // to the 500 below (should never happen given the keyspace).
            if (err.code === "23505" && !isAccessCodeConflict(err)) {
              response.statusCode = 409;
              response.body = JSON.stringify({ error: COURSE_IDENTITY_CONFLICT_MSG });
            } else {
              response.statusCode = 500;
              console.log(err);
              response.body = JSON.stringify({ error: "Internal server error" });
            }
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error:
              "source_course_id, course_name, course_department, course_number, course_access_code, course_student_access and a JSON body are required",
          });
        }
        break;
      case "GET /admin/courseInstructors":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.course_id
        ) {
          const { course_id } = event.queryStringParameters;

          // SQL query to fetch all instructors for a given course. Includes the
          // per-instructor OCELIA access flag (B4) so the detail pane can render
          // each instructor's access toggle.
          const instructors = await sqlConnectionTableCreator`
              SELECT u.user_email, u.first_name, u.last_name, e.access_enabled
              FROM "Enrolments" e
              JOIN "Users" u ON e.user_id = u.user_id
              WHERE e.course_id = ${course_id} AND e.enrolment_type = 'instructor';
            `;

          response.body = JSON.stringify(instructors);
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "course_id is required" });
        }
        break;
      case "GET /admin/instructorCourses":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.instructor_email
        ) {
          const { instructor_email } = event.queryStringParameters;

          // SQL query to fetch all courses for a given instructor. Includes the
          // per-instructor OCELIA access flag (B4) so the detail pane can render
          // each course's access toggle.
          const courses = await sqlConnectionTableCreator`
              SELECT c.course_id, c.course_name, c.course_department, c.course_number, e.access_enabled
              FROM "Enrolments" e
              JOIN "Courses" c ON e.course_id = c.course_id
              JOIN "Users" u ON e.user_id = u.user_id
              WHERE u.user_email = ${instructor_email} AND e.enrolment_type = 'instructor';
            `;

          response.body = JSON.stringify(courses);
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "instructor_email is required",
          });
        }
        break;
      case "POST /admin/updateCourseAccess":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.course_id &&
          event.queryStringParameters.access
        ) {
          const { course_id, access } = event.queryStringParameters;
          const accessBool = access.toLowerCase() === "true";

          // SQL query to update course access
          await sqlConnectionTableCreator`
                    UPDATE "Courses"
                    SET course_student_access = ${accessBool}
                    WHERE course_id = ${course_id};
                  `;

          response.body = JSON.stringify({
            message: "Course access updated successfully.",
          });
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "course_id and access query parameters are required",
          });
        }
        break;
      case "POST /admin/updateInstructorAccess":
        // Flip the per-instructor OCELIA access flag (B4) on one instructor's
        // enrolment in one course. Scoped to enrolment_type='instructor' so it
        // never touches a student enrolment, and it leaves every other
        // instructor's flag on the course untouched.
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.course_id &&
          event.queryStringParameters.instructor_email &&
          event.queryStringParameters.access
        ) {
          try {
            const { course_id, instructor_email, access } =
              event.queryStringParameters;
            const accessBool = access.toLowerCase() === "true";

            // Resolve the instructor's user_id from their email.
            const userResult = await sqlConnectionTableCreator`
                SELECT user_id
                FROM "Users"
                WHERE user_email = ${instructor_email};
              `;
            const user_id = userResult[0]?.user_id;

            if (!user_id) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Instructor email not found",
              });
              break;
            }

            const updated = await sqlConnectionTableCreator`
                UPDATE "Enrolments"
                SET access_enabled = ${accessBool}
                WHERE course_id = ${course_id}
                  AND user_id = ${user_id}
                  AND enrolment_type = 'instructor'
                RETURNING enrolment_id, access_enabled;
              `;

            if (updated.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Instructor is not enrolled in this course",
              });
              break;
            }

            response.body = JSON.stringify({
              message: "Instructor access updated successfully.",
              access_enabled: updated[0].access_enabled,
            });
          } catch (err) {
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error:
              "course_id, instructor_email and access query parameters are required",
          });
        }
        break;
      case "DELETE /admin/delete_instructor_enrolments":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.instructor_email
        ) {
          try {
            const { instructor_email } = event.queryStringParameters;

            // Retrieve the user's ID
            const userResult = await sqlConnectionTableCreator`
                        SELECT user_id 
                        FROM "Users"
                        WHERE user_email = ${instructor_email};
                    `;

            const userId = userResult[0]?.user_id;

            if (!userId) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "Instructor not found" });
              return;
            }

            // Delete all enrolments for the instructor
            await sqlConnectionTableCreator`
                        DELETE FROM "Enrolments"
                        WHERE user_id = ${userId} AND enrolment_type = 'instructor';
                    `;

            response.body = JSON.stringify({
              message: "Instructor enrolments deleted successfully.",
            });
          } catch (err) {
            await sqlConnectionTableCreator.rollback();
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = "instructor_email query parameter is required";
        }
        break;
      case "DELETE /admin/delete_course_instructor_enrolments":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.course_id
        ) {
          try {
            const { course_id } = event.queryStringParameters;

            // Delete all enrolments for the course where enrolment_type is 'instructor'
            await sqlConnectionTableCreator`
                      DELETE FROM "Enrolments"
                      WHERE course_id = ${course_id} AND enrolment_type = 'instructor';
                  `;

            response.body = JSON.stringify({
              message: "Course instructor enrolments deleted successfully.",
            });
          } catch (err) {
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = "course_id query parameter is required";
        }
        break;
      case "DELETE /admin/unenroll_instructor":
        // Remove ONE instructor's enrolment from ONE course (single pair) —
        // unlike delete_course_instructor_enrolments (all instructors on a
        // course) and delete_instructor_enrolments (all courses for an
        // instructor). Used by the detail-pane per-row Remove so other
        // instructors' access flags are left untouched. The FK cascade cleans up
        // this enrolment's Student_Modules.
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.course_id &&
          event.queryStringParameters.instructor_email
        ) {
          try {
            const { course_id, instructor_email } = event.queryStringParameters;

            const userResult = await sqlConnectionTableCreator`
                SELECT user_id
                FROM "Users"
                WHERE user_email = ${instructor_email};
              `;
            const user_id = userResult[0]?.user_id;

            if (!user_id) {
              response.statusCode = 404;
              response.body = JSON.stringify({
                error: "Instructor email not found",
              });
              break;
            }

            await sqlConnectionTableCreator`
                DELETE FROM "Enrolments"
                WHERE course_id = ${course_id}
                  AND user_id = ${user_id}
                  AND enrolment_type = 'instructor';
              `;

            response.body = JSON.stringify({
              message: "Instructor unenrolled from course successfully.",
            });
          } catch (err) {
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "course_id and instructor_email query parameters are required",
          });
        }
        break;
      case "DELETE /admin/delete_course":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.course_id
        ) {
          try {
            const { course_id } = event.queryStringParameters;

            // // Drop the table whose name is the course_id
            // await sqlConnectionTableCreator`
            //   DROP TABLE IF EXISTS ${sqlConnectionTableCreator(course_id)};
            // `;

            // Delete the course, related records will be automatically deleted due to cascading
            await sqlConnectionTableCreator`
                      DELETE FROM "Courses"
                      WHERE course_id = ${course_id};
                  `;

            response.body = JSON.stringify({
              message: "Course and related records deleted successfully.",
            });
          } catch (err) {
            await sqlConnection.rollback();
            response.statusCode = 500;
            console.log(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = "course_id query parameter is required";
        }
        break;
      case "POST /admin/elevate_instructor":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.email
        ) {
          const instructorEmail = event.queryStringParameters.email;

          try {
            // Check if the user exists
            const existingUser = await sqlConnectionTableCreator`
                          SELECT * FROM "Users"
                          WHERE user_email = ${instructorEmail};
                      `;

            if (existingUser.length > 0) {
              const userRoles = existingUser[0].roles;

              // Add the instructor role additively: an admin keeps admin and
              // also becomes an instructor; a student is converted; an existing
              // instructor is a no-op.
              const newRoles = computeRolesAfterElevation(userRoles);

              if (newRoles === null) {
                response.statusCode = 200;
                response.body = JSON.stringify({
                  message: "No changes made. User is already an instructor.",
                });
                break;
              }

              await sqlConnectionTableCreator`
                              UPDATE "Users"
                              SET roles = ${newRoles}
                              WHERE user_email = ${instructorEmail};
                          `;

              response.statusCode = 200;
              response.body = JSON.stringify({
                message: "User role updated to instructor.",
              });
              break;
            } else {
              // Create a new user with the role 'instructor'
              await sqlConnectionTableCreator`
                              INSERT INTO "Users" (user_email, roles)
                              VALUES (${instructorEmail}, ARRAY['instructor']);
                          `;

              response.statusCode = 201;
              response.body = JSON.stringify({
                message: "New user created and elevated to instructor.",
              });
            }
          } catch (err) {
            response.statusCode = 500;
            console.error(err);
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "Email is required" });
        }
        break;
      case "POST /admin/lower_instructor":
        if (
          event.queryStringParameters != null &&
          event.queryStringParameters.email
        ) {
          try {
            const userEmail = event.queryStringParameters.email;

            // Fetch the roles for the user
            const userRoleData = await sqlConnectionTableCreator`
                    SELECT roles, user_id
                    FROM "Users"
                    WHERE user_email = ${userEmail};
                  `;

            const userRoles = userRoleData[0]?.roles;
            const userId = userRoleData[0]?.user_id;

            if (!userRoles || !userRoles.includes("instructor")) {
              response.statusCode = 400;
              response.body = JSON.stringify({
                error: "User is not an instructor or doesn't exist",
              });
              break;
            }

            // Remove the instructor role while preserving any other roles
            // (an admin stays an admin); fall back to student only if that
            // would otherwise leave the user with no roles.
            const updatedRoles = computeRolesAfterDemotion(userRoles);

            // Update the roles in the database
            await sqlConnectionTableCreator`
                    UPDATE "Users"
                    SET roles = ${updatedRoles}
                    WHERE user_email = ${userEmail};
                  `;

            // Delete all enrolments where the enrolment type is instructor
            await sqlConnectionTableCreator`
                    DELETE FROM "Enrolments"
                    WHERE user_id = ${userId} AND enrolment_type = 'instructor';
                  `;

            response.statusCode = 200;
            response.body = JSON.stringify({
              message: `Instructor role removed for ${userEmail} and all instructor enrolments deleted.`,
            });
          } catch (err) {
            console.log(err);
            response.statusCode = 500;
            response.body = JSON.stringify({ error: "Internal server error" });
          }
        } else {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "email query parameter is missing",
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
