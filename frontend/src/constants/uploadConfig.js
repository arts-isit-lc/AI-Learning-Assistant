/**
 * Upload Progress Feedback — Configuration Constants
 *
 * Controls timing and thresholds for the file upload progress tracking
 * and data ingestion status polling system.
 */

/** Polling interval for checking file processing status (milliseconds) */
export const POLLING_INTERVAL_MS = 5000;

/** Time after which a file still processing is shown as "Still processing"
 *  ('timed_out') instead of its pipeline stage (seconds). Polling continues, and
 *  the label switches to Complete or Processing failed when the backend
 *  finishes. Large documents can take 15+ minutes; 300 s labelled them
 *  "Timed out" while they were still running (CLAUDE_HISTORY.md, 2026-12-15). */
export const POLLING_TIMEOUT_SECONDS = 1800;

/** Largest upload accepted (bytes). The backend's presigned POST enforces the
 *  same cap, which is the ingestion pipeline's own limit (security review L4);
 *  checking here just fails faster, before any request. */
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

/** XHR upload timeout matching presigned URL expiry (milliseconds) */
export const XHR_UPLOAD_TIMEOUT_MS = 300000;

/** Grace period before showing "Waiting for processing..." for not_found files (milliseconds) */
export const NOT_FOUND_GRACE_PERIOD_MS = 30000;

/** Threshold before showing warning for not_found files (milliseconds) */
export const NOT_FOUND_WARNING_THRESHOLD_MS = 60000;

/** File statuses that block the Save button. Includes the granular backend
 *  pipeline stages ('ingesting' -> 'enriching') so Publish stays gated until the
 *  file reaches 'complete'. */
export const BLOCKING_STATUSES = [
  'uploading',
  'upload_failed',
  'pending',
  'processing',
  'ingesting',
  'enriching',
  'not_found',
  'timed_out',
  'failed',
];

/** Terminal statuses that indicate a file is done (successfully or not) */
export const TERMINAL_STATUSES = ['complete', 'failed'];

/** Statuses that indicate polling should continue. Includes the granular
 *  pipeline stages so the poller keeps running through ingestion + enrichment. */
export const POLLING_ACTIVE_STATUSES = [
  'pending',
  'processing',
  'ingesting',
  'enriching',
  'not_found',
  'timed_out',
];
