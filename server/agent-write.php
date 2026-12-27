<?php
// Upload this file as it is. Its secrets and keys come from dashboard-config.php
// on the web host (see auth.php), so older notes below about filling in values
// in this file no longer apply.
declare(strict_types=1);

/**
 * Agent-write channel -- a SEPARATE, narrowly-scoped endpoint for an
 * unattended external Claude Code run to drop things for this dashboard
 * to pick up, distinct from sync.php's own all-or-nothing secret.
 *
 * WHY A SEPARATE FILE FROM dashboard-data.json. If live sync encryption
 * is on (js/synccrypto.js), that document's `data` value is ONE opaque
 * ciphertext blob -- sync.php never looks inside it, and this script
 * never has the key to either. There is no way to splice a single field
 * into an encrypted document from here, so this endpoint doesn't try:
 * it owns its OWN small, always-plaintext file,
 * dashboard-agent-staging.json, a transient mailbox, never the system
 * of record. A live browser session (which DOES hold the decryption
 * key, if one is set) periodically drains this into the real, synced
 * document via its own normal save path -- see
 * js/sync/agentstaging.js's drainAgentStaging(). Permanent storage is
 * still wherever every other field already lives.
 *
 * PERMISSION MODEL. $FIELD_PERMISSIONS below is the ONLY mutation
 * surface -- there is no generic "set an arbitrary path" primitive, and
 * no `delete` action exists anywhere in this file (not configured off,
 * literally unimplemented). Two fields are enabled:
 *   claudeSubscriptionUsage -- read + replace (a flat value, always
 *     wholesale-superseded, no history needed).
 *   agentInbox -- read + append (propose a new task-tree entry) +
 *     consume (remove specific entries by id -- used only by the
 *     browser's own drain step, after it has safely copied an entry
 *     into the real, synced data.agentInbox).
 * Proposed tasks are NEVER real tasks from this endpoint's point of
 * view -- nothing here has, or ever will have, a code path to
 * data.tasks. Only a human's own Accept click in the dashboard
 * (js/features/agentinbox.js) ever creates a real task.
 *
 *   GET  ?fields=claudeSubscriptionUsage,agentInbox
 *     -> {rev, updatedAt, claudeSubscriptionUsage, agentInbox}
 *   POST {rev, action:"replace", field:"claudeSubscriptionUsage", value}
 *   POST {rev, action:"append",  field:"agentInbox", value:{label, projectKey?, projectLabel?, nodes:[...]}}
 *
 *   STRUCTURE CONVENTION (all optional; omit for a one-off standalone task):
 *     projectKey / projectLabel  -- which long-lived project this batch
 *       belongs to ("dashboard", "bank-switch-advisor"). On Accept the
 *       browser finds-or-creates ONE persistent project task for that key;
 *       the batch's single root node IS that project (its other fields are
 *       ignored), so its children file straight under it. Nest groups
 *       (node.groupKey) beneath the root, items beneath the groups.
 *     node.groupKey -- marks a node as a reusable group inside the project
 *       ("build", "test-deploy"): the browser reuses the existing group
 *       task instead of creating a new one each batch.
 *     node.contexts -- ["With Claude"] for setup/build steps Claude can do,
 *       ["Mobile"] for things to try on the phone, etc.
 *     Keys are lowercase slugs [a-z0-9-], max 40; use the same ones every time.
 *
 *   EVERY TASK SAYS THESE, as the first lines of its notes (read by
 *   js/taskbrief.js, which has the full list). A step without them is refused
 *   with 400 and a message naming what is missing:
 *       Time: 15 min
 *       Kind: deploy|build|research|admin|call|errand|diy
 *       Priority: urgent|high|normal|low
 *       Done when: the check that proves it worked
 *       Why: what happens if it isn't done
 *     and optionally  Key: <slug>  (same job, same key: a newer batch updates
 *     the open task instead of adding another) and  First: <key or title>.
 *     It also needs a context. Groups, projects and parents of steps are exempt.
 *   POST {rev, action:"consume", field:"agentInbox", ids:[...]}
 *
 * Upload next to sync.php (cPanel -> File Manager), generate a secret
 * with `openssl rand -hex 32`, and set it below -- a DIFFERENT value
 * from sync.php's own $SECRET. Give that value only to the external
 * script's own config, never to anything under js/ in this repo, never
 * to Settings, never to IndexedDB/localStorage on any device other than
 * the one actually running the drain step (see README.md).
 */

// ---- Configuration ---------------------------------------------------

require_once __DIR__ . '/auth.php'; // loads dashboard-config.php
$AGENT_SECRET = dash_config('agent_secret');

// Same protected directory as sync.php's $DATA_FILE -- outside
// public_html, so none of these are directly web-reachable even if the
// .htaccess protecting them is ever lost.
$STAGING_FILE = dirname(__DIR__) . '/dashboard-agent-staging.json';
$RATE_LIMIT_FILE = dirname(__DIR__) . '/dashboard-agent-write-ratelimit.json';
$LOG_FILE = dirname(__DIR__) . '/dashboard-agent-write.log';

$MAX_BODY_BYTES = 200 * 1024;
$MAX_NODES_PER_PROPOSAL = 20;
$MAX_PENDING_ENTRIES = 15;
// Raised from 60 -- confirmed live as genuinely too tight: the browser's
// own drain step alone could hit 80/hour on the old 45s-shared-timer cadence
// before js/sync/autosync.js gave it its own slower DRAIN_MS timer. 180
// comfortably covers that drain (now ~12/hour per open tab) plus several
// tabs/devices plus a real burst of Claude-side proposals, while still being
// a real ceiling against genuine abuse.
$MAX_REQUESTS_PER_HOUR = 180;

// Same allowlist as sync.php/files.php -- the live browser's own drain
// step (js/sync/agentstaging.js) calls THIS endpoint too (GET, plus the
// consume/replace(null) follow-ups), using its own locally-held copy of
// $AGENT_SECRET, so it needs the same CORS treatment those endpoints
// already have. (An earlier version of this file shipped with no CORS
// handling at all on the theory that only an external script would ever
// call it -- wrong, since the browser has to drain the mailbox somehow;
// confirmed live as a real bug: the drain's own fetch() calls were
// silently CORS-blocked. The actual security boundary here was always
// the secret, never same-origin-ness, so this costs nothing.)
$ALLOWED_ORIGINS = [
    'https://philgewhite-maker.github.io',
    'http://localhost:8743',
    'http://localhost:5173',
];

// field => which actions are allowed. No 'delete' key anywhere in this
// table or this file -- not "false", unimplemented.
$FIELD_PERMISSIONS = [
    'claudeSubscriptionUsage' => ['read' => true, 'replace' => true,  'append' => false, 'consume' => false],
    'agentInbox'              => ['read' => true, 'replace' => false, 'append' => true,  'consume' => true],
    // Not stored: worked out on the spot for the weekly security check. Sent only when asked for by name.
    'serverVersions'          => ['read' => true, 'replace' => false, 'append' => false, 'consume' => false],
];

// ---- End of configuration --------------------------------------------

$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
if ($origin !== '' && in_array($origin, $ALLOWED_ORIGINS, true)) {
    header('Access-Control-Allow-Origin: ' . $origin);
    header('Vary: Origin');
}
header('Access-Control-Allow-Headers: Content-Type, X-Agent-Secret');
header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
header('Access-Control-Max-Age: 86400');
header('Content-Type: application/json');
header('Cache-Control: no-store');

// CORS preflight: must answer before the auth check, since the browser
// sends it without the secret header -- same reasoning sync.php's own
// OPTIONS handling documents.
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

function fail(int $code, string $message): void {
    http_response_code($code);
    echo json_encode(['error' => $message]);
    exit;
}

if (!dash_is_real_secret($AGENT_SECRET)) {
    fail(500, 'Server not configured: set agent_secret in dashboard-config.php');
}

// Own, independent check -- deliberately NOT routed through auth.php's
// dash_authorise()/master-secret-fallback machinery, so leaking this
// secret can never be confused with or grant sync.php's own access,
// and vice versa.
$provided = $_SERVER['HTTP_X_AGENT_SECRET'] ?? '';
if ($provided === '' || !hash_equals($AGENT_SECRET, (string) $provided)) {
    if ($provided !== '') {
        if (function_exists('dash_note_refusal')) dash_note_refusal('agent'); // absent from an older auth.php
    }
    fail(401, 'Bad or missing agent secret');
}

// ---- Rate limiting -----------------------------------------------------
// Same rolling-timestamps-in-a-file convention server/pair.php's own
// $MAX_FAILURES_PER_HOUR already uses, just for every request (not only
// failures) on this endpoint.

function rate_limit_check(string $file, int $maxPerHour): void {
    $now = time();
    $timestamps = [];
    if (is_file($file)) {
        $raw = json_decode((string) file_get_contents($file), true);
        if (is_array($raw)) $timestamps = $raw;
    }
    $timestamps = array_values(array_filter($timestamps, function ($t) use ($now) { return (int) $t > $now - 3600; }));
    if (count($timestamps) >= $maxPerHour) {
        fail(429, 'Too many requests to this channel this hour. Try again later.');
    }
    $timestamps[] = $now;
    file_put_contents($file, json_encode($timestamps));
}
rate_limit_check($RATE_LIMIT_FILE, $MAX_REQUESTS_PER_HOUR);

// ---- Audit log -----------------------------------------------------------
// Independent of dashboard-agent-staging.json, so it survives even if
// that file were ever tampered with -- one line per request, success
// AND failure, a short derived summary only, never the full payload.

function audit_log(string $file, string $action, string $field, bool $ok, ?int $rev, string $summary): void {
    $line = json_encode([
        'ts' => gmdate('c'),
        'ip' => $_SERVER['REMOTE_ADDR'] ?? '',
        'action' => $action,
        'field' => $field,
        'ok' => $ok,
        'rev' => $rev,
        'summary' => $summary,
    ]);
    file_put_contents($file, $line . "\n", FILE_APPEND | LOCK_EX);
}

// ---- Staging store ---------------------------------------------------

function blank_store(): array {
    return ['rev' => 0, 'updatedAt' => null, 'claudeSubscriptionUsage' => null, 'agentInbox' => []];
}
function read_store(string $file): array {
    $empty = blank_store();
    if (!is_file($file)) return $empty;
    $raw = file_get_contents($file);
    if ($raw === false || $raw === '') return $empty;
    $parsed = json_decode($raw, true);
    if (!is_array($parsed) || !array_key_exists('rev', $parsed)) return $empty;
    return [
        'rev' => (int) $parsed['rev'],
        'updatedAt' => $parsed['updatedAt'] ?? null,
        'claudeSubscriptionUsage' => $parsed['claudeSubscriptionUsage'] ?? null,
        'agentInbox' => is_array($parsed['agentInbox'] ?? null) ? $parsed['agentInbox'] : [],
    ];
}
function write_store(string $file, array $store): void {
    $tmp = $file . '.tmp';
    if (file_put_contents($tmp, json_encode($store)) === false) {
        fail(500, 'Could not write staging file -- check directory permissions');
    }
    rename($tmp, $file);
}

// ---- Validators --------------------------------------------------------

// A stable, human-chosen slug ("dashboard", "bank-switch-advisor",
// "test-deploy") the browser matches against tasks it already created
// from earlier batches. NOT a task id -- this endpoint has no read access
// to data.tasks, so the proposer can only ever use a consistent vocabulary.
// Anything that isn't a plain lowercase slug is dropped to ''.
function clean_key($v): string {
    $s = is_string($v) ? strtolower(trim($v)) : '';
    return preg_match('/^[a-z0-9][a-z0-9-]{0,39}$/', $s) === 1 ? $s : '';
}

function valid_attachment_id(?string $id): bool {
    return is_string($id) && preg_match('/^[a-f0-9]{32}$/', $id) === 1;
}

// Validates and sanitises a proposed task-tree payload -- everything
// here is enforced server-side, never trusted from the client. Returns
// a cleaned node array, or fails the request outright.
function validate_proposal_nodes($nodes): array {
    if (!is_array($nodes) || count($nodes) < 1 || count($nodes) > 20) {
        fail(400, 'Proposal must have between 1 and 20 nodes.');
    }
    $tempIds = [];
    foreach ($nodes as $n) {
        if (!is_array($n) || !isset($n['tempId']) || !is_string($n['tempId'])) fail(400, 'Every node needs a tempId.');
        $tempIds[] = $n['tempId'];
    }
    if (count($tempIds) !== count(array_unique($tempIds))) fail(400, 'Duplicate tempId in proposal.');

    $roots = array_filter($nodes, function ($n) { return !isset($n['parentTempId']) || $n['parentTempId'] === null || $n['parentTempId'] === ''; });
    if (count($roots) !== 1) fail(400, 'Proposal must have exactly one root node (parentTempId: null).');

    // Reachability from the root -- catches cycles and dangling parents
    // in one pass, same idea a topological sort uses.
    $rootNode = array_values($roots)[0];
    $reached = [$rootNode['tempId'] => true];
    $changed = true;
    while ($changed) {
        $changed = false;
        foreach ($nodes as $n) {
            $pid = $n['parentTempId'] ?? null;
            if ($pid !== null && $pid !== '' && isset($reached[$pid]) && !isset($reached[$n['tempId']])) {
                $reached[$n['tempId']] = true;
                $changed = true;
            }
        }
    }
    if (count($reached) !== count($nodes)) fail(400, 'Every node must resolve to the root via parentTempId, with no cycles.');

    $clean = [];
    foreach ($nodes as $n) {
        $title = isset($n['title']) ? trim((string) $n['title']) : '';
        if ($title === '' || mb_strlen($title) > 200) fail(400, 'Every node needs a title, 1-200 characters.');
        $attachments = [];
        if (isset($n['attachments']) && is_array($n['attachments'])) {
            foreach ($n['attachments'] as $a) {
                if (is_array($a) && valid_attachment_id($a['id'] ?? null)) {
                    $attachments[] = [
                        'id' => $a['id'],
                        'name' => isset($a['name']) ? (string) $a['name'] : '',
                        'type' => isset($a['type']) ? (string) $a['type'] : '',
                        'size' => isset($a['size']) ? (int) $a['size'] : 0,
                    ];
                }
                // An id that doesn't match files.php's own 32-hex shape is
                // silently dropped, not stored -- it isn't a real
                // server-issued attachment id.
            }
        }
        $clean[] = [
            'tempId' => (string) $n['tempId'],
            'parentTempId' => (isset($n['parentTempId']) && $n['parentTempId'] !== '') ? (string) $n['parentTempId'] : null,
            'title' => $title,
            'notes' => isset($n['notes']) ? (string) $n['notes'] : '',
            'due' => isset($n['due']) ? (string) $n['due'] : '',
            'link' => isset($n['link']) ? (string) $n['link'] : '',
            'contexts' => (isset($n['contexts']) && is_array($n['contexts'])) ? array_values(array_map('strval', $n['contexts'])) : [],
            'attachments' => $attachments,
            'forConnectionId' => isset($n['forConnectionId']) ? (string) $n['forConnectionId'] : '',
            'wantSpec' => $n['wantSpec'] ?? null,
            'groupKey' => clean_key($n['groupKey'] ?? null),
            // 'source' is deliberately never read from the client here --
            // provenance is synthesized at Accept time in the browser,
            // never trusted from the wire.
        ];
    }
    return $clean;
}

// What each step leaves out. Mirrors js/taskbrief.js: labelled lines count only
// at the top of the notes. Returns lines like '"Upload x": no Time, no Why'.
function missing_details(array $nodes, bool $hasProject): array {
    $parents = [];
    foreach ($nodes as $n) if ($n['parentTempId'] !== null) $parents[$n['parentTempId']] = true;
    $out = [];
    foreach ($nodes as $n) {
        $single = count($nodes) === 1;
        if (isset($parents[$n['tempId']]) || ($n['groupKey'] !== '' && !$single) || ($hasProject && $n['parentTempId'] === null && !$single)) continue;
        $have = [];
        foreach (preg_split('/\r\n|\n|\r/', $n['notes']) as $line) {
            if (trim($line) === '') continue;
            if (!preg_match('/^\s*(time|kind|priority|key|first|done when|why)\s*:\s*(.+?)\s*$/i', $line, $m)) break;
            $have[strtolower($m[1])] = strtolower($m[2]);
        }
        $gaps = [];
        if (!preg_match('/[1-9]/', $have['time'] ?? '')) $gaps[] = 'Time';
        if (!in_array($have['kind'] ?? '', ['deploy', 'build', 'research', 'admin', 'call', 'errand', 'diy'], true)) $gaps[] = 'Kind';
        if (!in_array($have['priority'] ?? '', ['urgent', 'high', 'normal', 'low'], true)) $gaps[] = 'Priority';
        if (($have['done when'] ?? '') === '') $gaps[] = 'Done when';
        if (($have['why'] ?? '') === '') $gaps[] = 'Why';
        if (count(array_filter($n['contexts'], function ($c) { return trim($c) !== ''; })) === 0) $gaps[] = 'a context';
        if ($gaps) $out[] = '"' . mb_substr($n['title'], 0, 80) . '": no ' . implode(', no ', $gaps);
    }
    return $out;
}

// Version numbers only: no paths, settings or host name.
function server_versions(): array {
    $curl = function_exists('curl_version') ? curl_version() : [];
    return [
        'php' => PHP_VERSION,
        'sqlite' => class_exists('SQLite3') ? (string) (SQLite3::version()['versionString'] ?? '') : '',
        'openssl' => defined('OPENSSL_VERSION_TEXT') ? OPENSSL_VERSION_TEXT : '',
        'curl' => is_array($curl) ? (string) ($curl['version'] ?? '') : '',
    ];
}

// ---- Request handling ----------------------------------------------------

$rawBody = file_get_contents('php://input') ?: '';
if (strlen($rawBody) > $MAX_BODY_BYTES) {
    audit_log($LOG_FILE, 'unknown', 'unknown', false, null, 'body too large');
    fail(400, 'Request body too large.');
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($method === 'GET') {
    $requested = isset($_GET['fields']) ? array_map('trim', explode(',', (string) $_GET['fields'])) : array_keys($FIELD_PERMISSIONS);
    $store = read_store($STAGING_FILE);
    $out = ['rev' => $store['rev'], 'updatedAt' => $store['updatedAt']];
    foreach ($requested as $f) {
        if (!isset($FIELD_PERMISSIONS[$f]) || !$FIELD_PERMISSIONS[$f]['read']) continue; // unlisted/unreadable fields are silently omitted, never a 400
        if ($f === 'serverVersions') {
            if (isset($_GET['fields'])) $out[$f] = server_versions();
            continue;
        }
        $out[$f] = $store[$f] ?? null;
    }
    audit_log($LOG_FILE, 'read', implode(',', $requested), true, $store['rev'], 'read ' . implode(',', array_keys($out)));
    echo json_encode($out);
    exit;
}

if ($method !== 'POST') {
    fail(405, 'Use GET or POST');
}

$body = json_decode($rawBody, true);
if (!is_array($body) || !array_key_exists('rev', $body) || !isset($body['action']) || !isset($body['field'])) {
    fail(400, 'Expected a JSON body of {rev, action, field, ...}');
}
$action = (string) $body['action'];
$field = (string) $body['field'];

if (!isset($FIELD_PERMISSIONS[$field])) {
    audit_log($LOG_FILE, $action, $field, false, null, 'field not allowlisted');
    fail(400, "Field \"$field\" is not writable through this channel.");
}
$perm = $FIELD_PERMISSIONS[$field];
if (!in_array($action, ['replace', 'append', 'consume'], true) || !($perm[$action] ?? false)) {
    audit_log($LOG_FILE, $action, $field, false, null, 'action not allowed for field');
    fail(400, "Action \"$action\" is not allowed on field \"$field\".");
}

// Serialise writers -- identical lock discipline to sync.php, just on
// this separate file.
$lock = fopen($STAGING_FILE . '.lock', 'c');
if ($lock === false) fail(500, 'Could not open lock file -- check directory permissions');
flock($lock, LOCK_EX);

$current = read_store($STAGING_FILE);
if ((int) $body['rev'] !== $current['rev']) {
    flock($lock, LOCK_UN);
    fclose($lock);
    audit_log($LOG_FILE, $action, $field, false, $current['rev'], 'stale rev');
    http_response_code(409);
    echo json_encode([
        'error' => 'Out of date',
        'rev' => $current['rev'],
        'updatedAt' => $current['updatedAt'],
        'claudeSubscriptionUsage' => $current['claudeSubscriptionUsage'],
        'agentInbox' => $current['agentInbox'],
    ]);
    exit;
}

$responseExtra = [];

if ($action === 'replace' && $field === 'claudeSubscriptionUsage') {
    $value = $body['value'] ?? null;
    if ($value !== null && !is_array($value)) {
        flock($lock, LOCK_UN); fclose($lock);
        audit_log($LOG_FILE, $action, $field, false, $current['rev'], 'bad value shape');
        fail(400, 'value must be an object or null.');
    }
    $current['claudeSubscriptionUsage'] = $value;
} elseif ($action === 'append' && $field === 'agentInbox') {
    if (count($current['agentInbox']) >= $MAX_PENDING_ENTRIES) {
        flock($lock, LOCK_UN); fclose($lock);
        audit_log($LOG_FILE, $action, $field, false, $current['rev'], 'backlog full');
        fail(429, 'Pending backlog full (' . $MAX_PENDING_ENTRIES . ') -- ask the user to review data.agentInbox before proposing more.');
    }
    $value = $body['value'] ?? null;
    if (!is_array($value) || !isset($value['nodes'])) {
        flock($lock, LOCK_UN); fclose($lock);
        audit_log($LOG_FILE, $action, $field, false, $current['rev'], 'bad value shape');
        fail(400, 'value must be {label, nodes:[...]}.');
    }
    $cleanNodes = validate_proposal_nodes($value['nodes']); // fails the request itself on any problem
    $gaps = missing_details($cleanNodes, clean_key($value['projectKey'] ?? null) !== '');
    $label = trim((string) ($value['label'] ?? ''));
    $waiting = array_filter($current['agentInbox'], function ($e) use ($label) { return $label !== '' && strcasecmp(trim((string) ($e['label'] ?? '')), $label) === 0; });
    if ($gaps || $waiting) {
        flock($lock, LOCK_UN); fclose($lock);
        audit_log($LOG_FILE, $action, $field, false, $current['rev'], $gaps ? 'missing details' : 'same label waiting');
        if ($waiting) fail(400, 'A batch called "' . $label . '" is already waiting in the inbox. Nothing was added.');
        fail(400, 'Nothing was added. Start each task\'s notes with Time, Kind, Priority, Done when and Why lines, and give it a context (see the top of server/agent-write.php). ' . implode('; ', $gaps));
    }
    $id = bin2hex(random_bytes(8)); // 16 hex chars -- a different length from both uid()'s format and files.php's 32-hex ids, so an id's shape alone says which system minted it
    $entry = [
        'id' => $id,
        'label' => isset($value['label']) ? (string) $value['label'] : '',
        'projectKey' => clean_key($value['projectKey'] ?? null),
        'projectLabel' => isset($value['projectLabel']) ? mb_substr(trim((string) $value['projectLabel']), 0, 80) : '',
        'nodes' => $cleanNodes,
        'createdAt' => gmdate('c'),
    ];
    $current['agentInbox'][] = $entry;
    $responseExtra['id'] = $id;
} elseif ($action === 'consume' && $field === 'agentInbox') {
    $ids = $body['ids'] ?? [];
    if (!is_array($ids)) {
        flock($lock, LOCK_UN); fclose($lock);
        audit_log($LOG_FILE, $action, $field, false, $current['rev'], 'bad ids shape');
        fail(400, 'ids must be an array.');
    }
    $idSet = array_map('strval', $ids);
    $current['agentInbox'] = array_values(array_filter($current['agentInbox'], function ($e) use ($idSet) {
        return !in_array($e['id'], $idSet, true);
    }));
} else {
    flock($lock, LOCK_UN); fclose($lock);
    audit_log($LOG_FILE, $action, $field, false, $current['rev'], 'unreachable action/field combination');
    fail(400, 'Unsupported action/field combination.');
}

$current['rev'] = $current['rev'] + 1;
$current['updatedAt'] = gmdate('c');
write_store($STAGING_FILE, $current);

flock($lock, LOCK_UN);
fclose($lock);

$summary = $action === 'append' ? "append agentInbox: '" . ($entry['label'] ?? '') . "' (" . count($cleanNodes ?? []) . " nodes)" : "$action $field";
audit_log($LOG_FILE, $action, $field, true, $current['rev'], $summary);

echo json_encode(array_merge(['rev' => $current['rev'], 'updatedAt' => $current['updatedAt']], $responseExtra));
