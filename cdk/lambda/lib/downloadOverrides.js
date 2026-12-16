/**
 * Response overrides for presigned GET URLs of uploaded files.
 *
 * Uploaded files are served from the bucket's S3 domain, not the app's, so an
 * uploaded HTML page can't read the app's sign-in tokens. Opened from a
 * presigned URL, though, it renders as a live page at an AWS address, which is
 * useful for phishing. Files a browser would render as an active document are
 * therefore served as downloads: S3 applies the response-content-disposition
 * and response-content-type overrides signed into the URL.
 */

// Extensions a browser renders as a document that can run script. Uploads
// allow html and htm today; the others are listed in case they're added.
const ACTIVE_DOCUMENT_EXTENSIONS = new Set(["html", "htm", "xhtml", "xht", "svg", "xml"]);

function extensionOf(name) {
  const base = String(name || "").split("/").pop();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/**
 * Content-Disposition for a download, with an ASCII fallback name and the
 * RFC 5987 UTF-8 name. Quotes, backslashes and control characters never reach
 * the header.
 */
function attachmentDisposition(fileName) {
  const name = String(fileName || "download").replace(/[\r\n"\\]/g, "_");
  const ascii = name.replace(/[^A-Za-z0-9._ -]/g, "_");
  const utf8 = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/**
 * Extra GetObjectCommand parameters for an object key: none for ordinary
 * files, a forced download for active documents. `downloadName` is the name
 * the user sees (defaults to the key's last segment); `fileType` is the stored
 * type, checked as well as the key's extension.
 */
function downloadOverrides(key, { downloadName, fileType } = {}) {
  const active =
    ACTIVE_DOCUMENT_EXTENSIONS.has(extensionOf(key)) ||
    ACTIVE_DOCUMENT_EXTENSIONS.has(String(fileType || "").toLowerCase());
  if (!active) return {};
  return {
    ResponseContentDisposition: attachmentDisposition(downloadName || String(key).split("/").pop()),
    ResponseContentType: "application/octet-stream",
  };
}

module.exports = { downloadOverrides, attachmentDisposition, ACTIVE_DOCUMENT_EXTENSIONS };
