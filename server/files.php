<?php
// Upload this file as it is. Its secrets and keys come from dashboard-config.php
// on the web host (see auth.php), so older notes below about filling in values
// in this file no longer apply.
declare(strict_types=1);

/**
 * Dashboard attachment endpoint.
 *
 * Task attachments can't live in the synced JSON document: every save
 * rewrites that document whole, so a single 5MB PDF would make every sync
 * push 5MB. Instead the *bytes* live here, one file each, and only small
 * metadata (id, name, type, size) travels in the synced document. That
 * metadata is what makes an attachment appear on your other devices; this
 * endpoint is what lets them actually fetch it.
 *
 *   POST ?action=upload   raw body = file bytes    -> {id, name, type, size}
 *   GET  ?id=<id>                                  -> the file bytes
 *   POST ?action=delete&id=<id>                    -> {ok:true}
 *   POST ?action=undelete&id=<id>                  -> {ok:true}  (404 once purged)
 *
 * A deleted file is moved to a "trash" folder beside the others and purged
 * after $TRASH_DAYS, so a wrong delete (or a wrong clean-up) can be undone.
 *
 * Upload to your Krystal hosting next to sync.php (cPanel -> File Manager)
 * and set $SECRET below to the SAME value as sync.php. See README.md,
 * "Task attachments".
 */

// ---- Configuration ---------------------------------------------------

// Must match sync.php exactly. Anything that knows it can read, upload and
// delete your attachments, so treat it like a password.
require_once __DIR__ . '/auth.php'; // loads dashboard-config.php
// The shared secret lives in dashboard-config.php (see auth.php); leave this empty.
$SECRET = '';

// Same value as server/agent-write.php's $AGENT_SECRET -- lets that
// separate, narrowly-scoped channel upload an attachment for a task
// proposal BEFORE a human has reviewed it (so the metadata already
// exists by the time it's Accepted; see js/features/agentinbox.js,
// which never re-uploads). Grants upload only -- never list, download,
// or delete -- so even a fully compromised agent secret can add a file
// but never read or remove any existing one. Leave on the placeholder
// to disable this path entirely.
$AGENT_SECRET = dash_config('agent_secret');

// Where the files live. Defaults to a directory ABOVE this script, which on
// cPanel means outside public_html — so an uploaded file can never be
// fetched directly over the web, or executed as a script, even if the
// .htaccess protecting it is ever lost. Only change this if you are certain
// the new location is not web-served.
$FILE_DIR = dirname(__DIR__) . '/dashboard-files';

// Refuse anything larger. Note your host's own `post_max_size` /
// `upload_max_filesize` also apply and are often lower (Krystal defaults to
// around 64M) — whichever is smallest wins.
$MAX_BYTES = 25 * 1024 * 1024;

// How long a deleted file can still be put back.
$TRASH_DAYS = 30;

$ALLOWED_ORIGINS = [
    'https://philgewhite-maker.github.io',
    'http://localhost:8743',
    'http://localhost:5173',
];

// ---- End of configuration --------------------------------------------

$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
if ($origin !== '' && in_array($origin, $ALLOWED_ORIGINS, true)) {
    header('Access-Control-Allow-Origin: ' . $origin);
    header('Vary: Origin');
}
header('Access-Control-Allow-Headers: Content-Type, X-Sync-Secret, X-Agent-Secret, X-File-Name, X-File-Type');
header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
header('Access-Control-Max-Age: 86400');
header('Cache-Control: no-store');
// Never let a browser guess a stored file's type: an uploaded .html or .svg
// served as such from this domain would run as a page on it. Combined with
// the forced download below, an attachment can only ever be saved, not
// executed in the origin's context.
header('X-Content-Type-Options: nosniff');

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

function fail(int $code, string $message): void {
    http_response_code($code);
    header('Content-Type: application/json');
    echo json_encode(['error' => $message]);
    exit;
}

// Read this early (normally set further down) -- the scoped-auth branch
// just below needs to know the method+action before the usual checks run.
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$action = $_GET['action'] ?? '';

$authorised = false;
// Scoped path: the agent-write channel may ONLY ever upload a new file,
// never list, fetch, or delete an existing one -- that's enforced here
// by the method+action check, not by anything the client claims.
if ($method === 'POST' && $action === 'upload' && dash_is_real_secret($AGENT_SECRET)) {
    $agentProvided = $_SERVER['HTTP_X_AGENT_SECRET'] ?? '';
    if ($agentProvided !== '' && hash_equals($AGENT_SECRET, (string) $agentProvided)) {
        $authorised = true;
    }
}
// Normal path: everything else, and an upload that didn't present a
// valid agent secret, falls through to the existing, completely
// unchanged sync-secret check -- the live browser's own attachment
// flow (still using X-Sync-Secret) is byte-for-byte unaffected.
if (!$authorised) {
    $provided = $_SERVER['HTTP_X_SYNC_SECRET'] ?? '';
    require_once __DIR__ . '/auth.php';
    if (!dash_secret_configured($SECRET)) {
        fail(500, 'Server not configured: set master_secret in dashboard-config.php');
    }
    // Accepts this file's $SECRET or any per-device token issued by pair.php
    // -- see auth.php for why a device carrying its own token is worth the
    // extra file. Backwards compatible: with no devices paired, this behaves
    // exactly as the old hash_equals check did.
    if (!dash_authorise((string) $provided, $SECRET)['ok']) {
        fail(401, 'Bad or missing sync secret');
    }
}

if (!is_dir($FILE_DIR) && !mkdir($FILE_DIR, 0700, true) && !is_dir($FILE_DIR)) {
    fail(500, 'Could not create the attachments directory — check permissions');
}

// Ids are generated here, never taken from the client, and validated on the
// way back in. That is what stops a crafted id like "../../sync.php" from
// reading or deleting something it shouldn't.
function valid_id(?string $id): bool {
    return is_string($id) && preg_match('/^[a-f0-9]{32}$/', $id) === 1;
}

if ($method === 'GET') {
    $id = $_GET['id'] ?? null;
    if (!valid_id($id)) fail(400, 'Bad file id');
    $path = $FILE_DIR . '/' . $id . '.bin';
    $metaPath = $FILE_DIR . '/' . $id . '.json';
    if (!is_file($path)) fail(404, 'No such file');

    $meta = is_file($metaPath) ? json_decode((string) file_get_contents($metaPath), true) : null;
    $name = is_array($meta) && isset($meta['name']) ? (string) $meta['name'] : 'attachment';
    // Strip anything that could break out of the quoted filename or inject a
    // second header line.
    $safeName = preg_replace('/[^A-Za-z0-9._ \-()]/', '_', $name);
    if ($safeName === '' || $safeName === null) $safeName = 'attachment';

    // Deliberately application/octet-stream + attachment rather than the
    // stored MIME type: the client knows the real type from the synced
    // metadata, and this guarantees the browser saves the file instead of
    // rendering it on this origin.
    header('Content-Type: application/octet-stream');
    header('Content-Disposition: attachment; filename="' . $safeName . '"');
    header('Content-Length: ' . (string) filesize($path));
    readfile($path);
    exit;
}

if ($method !== 'POST') {
    fail(405, 'Use GET or POST');
}

if ($action === 'delete') {
    $id = $_GET['id'] ?? null;
    if (!valid_id($id)) fail(400, 'Bad file id');
    $trash = $FILE_DIR . '/trash';
    if (!is_dir($trash) && !@mkdir($trash, 0700) && !is_dir($trash)) fail(500, 'Could not create the trash folder, so nothing was deleted');
    foreach (['.bin', '.json'] as $ext) {
        $from = $FILE_DIR . '/' . $id . $ext;
        if (!is_file($from)) continue;
        @touch($from); // the purge below counts from the delete, not the upload
        if (!@rename($from, $trash . '/' . $id . $ext)) fail(500, 'Could not move the file to the trash, so it was not deleted');
    }
    foreach (glob($trash . '/*') ?: [] as $old) {
        if (is_file($old) && (int) @filemtime($old) < time() - $TRASH_DAYS * 86400) @unlink($old);
    }
    header('Content-Type: application/json');
    echo json_encode(['ok' => true]);
    exit;
}

if ($action === 'undelete') {
    $id = $_GET['id'] ?? null;
    if (!valid_id($id)) fail(400, 'Bad file id');
    if (!is_file($FILE_DIR . '/trash/' . $id . '.bin')) {
        fail(404, is_file($FILE_DIR . '/' . $id . '.bin') ? 'That file is not deleted' : 'No copy kept');
    }
    // The details first: if that fails, the file itself is still in the trash.
    foreach (['.json', '.bin'] as $ext) {
        $from = $FILE_DIR . '/trash/' . $id . $ext;
        if (is_file($from) && !@rename($from, $FILE_DIR . '/' . $id . $ext)) fail(500, 'Could not put the file back');
    }
    header('Content-Type: application/json');
    echo json_encode(['ok' => true]);
    exit;
}

// ---- Upload ----------------------------------------------------------

$bytes = file_get_contents('php://input');
if ($bytes === false || $bytes === '') {
    fail(400, 'Empty upload — the file may be larger than the server allows (post_max_size)');
}
if (strlen($bytes) > $MAX_BYTES) {
    fail(413, 'File too large (limit ' . round($MAX_BYTES / 1048576) . 'MB)');
}

// Sent URL-encoded so non-ASCII filenames survive being put in a header.
$name = rawurldecode((string) ($_SERVER['HTTP_X_FILE_NAME'] ?? 'attachment'));
$type = (string) ($_SERVER['HTTP_X_FILE_TYPE'] ?? 'application/octet-stream');
// The name is only ever echoed back as data or used for a download prompt,
// never as a path, but trimming control characters keeps it sane either way.
$name = trim(preg_replace('/[\x00-\x1F\x7F]/', '', $name) ?? '');
if ($name === '') $name = 'attachment';
if (strlen($name) > 200) $name = substr($name, 0, 200);
// Delimiter is ~ rather than #, because # is itself a legal character here —
// using it as the delimiter ended the pattern early and made every type fall
// back to octet-stream.
if (!preg_match('~^[A-Za-z0-9!/#$&^_.+-]{1,120}$~', $type)) $type = 'application/octet-stream';

try {
    $id = bin2hex(random_bytes(16));
} catch (Exception $e) {
    fail(500, 'Could not generate a file id');
}

// Write to a temp file and rename, so a reader can never see a half-written
// upload — same reasoning as sync.php.
$tmp = $FILE_DIR . '/' . $id . '.tmp';
if (file_put_contents($tmp, $bytes) === false) {
    fail(500, 'Could not write the file — check directory permissions');
}
if (!rename($tmp, $FILE_DIR . '/' . $id . '.bin')) fail(500, 'Could not store the file');
file_put_contents($FILE_DIR . '/' . $id . '.json', json_encode([
    'name' => $name,
    'type' => $type,
    'size' => strlen($bytes),
    'uploadedAt' => gmdate('c'),
]));

header('Content-Type: application/json');
echo json_encode([
    'id' => $id,
    'name' => $name,
    'type' => $type,
    'size' => strlen($bytes),
]);
