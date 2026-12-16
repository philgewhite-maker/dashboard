<?php
// Upload this file as it is, next to sync.php. It holds no secrets.
declare(strict_types=1);

/**
 * Lockdown control. It can report the lock and set it. It can NOT clear it,
 * and neither can anything else in this folder: to unlock, the owner deletes
 * dashboard-LOCKED (one folder above public_html) in the hosting control
 * panel's file manager. See the lockdown section of auth.php.
 *
 *   GET  ?action=status            {locked, at, by, watch, alerts}
 *   POST ?action=lock   {reason}   sets the lock and alerts
 *   POST ?action=report {id, detail}  a watched item on another machine was
 *                                  touched; locks when that id is tier 2 or 3
 *   POST ?action=test              sends a test alert; locks nothing
 *
 * status, lock and test take the dashboard's own credential (X-Sync-Secret).
 * status, lock and report take report_secret from dashboard-watch.php
 * (X-Lockdown-Secret), which can do nothing else: stolen, it can only lock.
 */

define('DASH_LOCK_EXEMPT', true); // must still answer while locked
require_once __DIR__ . '/auth.php';

$origin = (string) ($_SERVER['HTTP_ORIGIN'] ?? '');
if ($origin !== '' && in_array($origin, $DASH_LOCK_ORIGINS, true)) {
    header('Access-Control-Allow-Origin: ' . $origin);
    header('Vary: Origin');
}
header('Access-Control-Allow-Headers: Content-Type, X-Sync-Secret, X-Lockdown-Secret');
header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
header('Access-Control-Max-Age: 86400');
header('Content-Type: application/json');
header('Cache-Control: no-store');
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

function fail(int $code, string $message): void {
    http_response_code($code);
    echo json_encode(['error' => $message]);
    exit;
}

$watch = dash_watch();
$reportSecret = (string) ($watch['report_secret'] ?? '');
$isReporter = dash_is_real_secret($reportSecret)
    && hash_equals($reportSecret, (string) ($_SERVER['HTTP_X_LOCKDOWN_SECRET'] ?? ''));
$isOwner = !$isReporter && dash_authorise((string) ($_SERVER['HTTP_X_SYNC_SECRET'] ?? ''))['ok'];
if (!$isOwner && !$isReporter) fail(401, 'Bad or missing secret');

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$action = (string) ($_GET['action'] ?? '');

if ($method === 'GET' && $action === 'status') {
    $info = dash_lock_active() ? json_decode((string) strtok((string) @file_get_contents($DASH_LOCK_FILE), "\n"), true) : null;
    $alert = is_array($watch['alert'] ?? null) ? $watch['alert'] : [];
    echo json_encode([
        'locked' => dash_lock_active(),
        'at' => is_array($info) ? ($info['at'] ?? null) : null,
        'by' => is_array($info) ? ($info['by'] ?? null) : null,
        'watch' => $watch['state'],
        'alerts' => [
            'telegram' => dash_is_real_secret((string) ($alert['telegram_bot_token'] ?? '')) && dash_is_real_secret((string) ($alert['telegram_chat_id'] ?? '')),
            'email' => dash_is_real_secret((string) ($alert['email_to'] ?? '')),
        ],
    ]);
    exit;
}

if ($method !== 'POST') fail(405, 'Use GET ?action=status, or POST');
$raw = (string) file_get_contents('php://input', false, null, 0, 8192);
$body = json_decode($raw, true);
if (!is_array($body)) $body = [];

if ($action === 'lock') {
    $was = dash_lock_active();
    $reason = dash_plain((string) ($body['reason'] ?? ''), 120);
    $ok = dash_lock_set(($isOwner ? 'owner' : 'reporter') . ($reason !== '' ? ": {$reason}" : ''));
    if (!$was && dash_alert_due('lock-request', 3)) {
        dash_alert_send("Dashboard alert\n" . ($ok ? 'The web host was LOCKED on request.' : 'A lock was requested but FAILED.')
            . "\n{$reason}\nAt " . gmdate('Y-m-d H:i:s') . ' UTC, from ' . dash_plain((string) ($_SERVER['REMOTE_ADDR'] ?? ''), 45), 3);
    }
    if (!$ok) fail(500, 'Could not write the lock file. Check directory permissions.');
    echo json_encode(['locked' => true]);
    exit;
}

if ($action === 'report') {
    if (!$isReporter) fail(403, 'Reports need the lockdown secret');
    $id = (string) ($body['id'] ?? '');
    $entry = is_array($watch['reports'] ?? null) ? ($watch['reports'][$id] ?? null) : null;
    if (!is_array($entry)) fail(400, 'Unknown id');
    // "sweep": one program read everything at once, as a backup does. Worth
    // an alert, never worth a lock.
    if (!empty($body['sweep'])) $entry['lock'] = false;
    dash_watch_hit(['id' => $id] + $entry, 'Reported: ' . dash_plain((string) ($body['detail'] ?? ''), 140));
    echo json_encode(['ok' => true, 'locked' => dash_lock_active()]);
    exit;
}

if ($action === 'test') {
    if (!$isOwner) fail(403, 'Tests need the dashboard credential');
    if (!dash_alert_due('test', 2)) fail(429, 'A test was sent in the last 10 minutes.');
    echo json_encode(['sent' => dash_alert_send("Dashboard alert test. Nothing is wrong and nothing was locked.\nAt " . gmdate('Y-m-d H:i:s') . ' UTC', 2)]);
    exit;
}

fail(400, 'Unknown action. Use status, lock, report or test. Nothing here can unlock.');
