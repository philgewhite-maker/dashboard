<?php
/**
 * Shared authorisation for every dashboard endpoint.
 *
 * WHY THIS EXISTS
 *
 * Until now there was one secret, pasted into nine server files and typed
 * into every device. That has two costs that only show up later:
 *
 *   1. Getting it onto a new device means sending it through something
 *      that keeps a copy -- a chat to yourself, an email draft, clipboard
 *      history, a screenshot. The credential outlives the moment it was
 *      needed, in a place nobody is watching.
 *   2. One string authenticates everything, so losing a laptop means
 *      rotating a secret that lives in nine files and five devices. In
 *      practice that means never rotating it.
 *
 * So a device can now carry its OWN token instead. Tokens are issued by
 * pair.php in exchange for a one-time code that expires in minutes, which
 * is the whole point: the thing that travels between devices is useless
 * by the time anyone could find it in a chat log.
 *
 * BACKWARDS COMPATIBLE ON PURPOSE. A master secret still set in an older
 * endpoint upload keeps working, so uploading these files in any order never locks you
 * out, and devices paired the old way carry on until you migrate them.
 * Turn allow_master_secret off once every device has its own token --
 * that is the step that actually retires the shared secret, and it is
 * deliberately yours to take rather than something a file upload does to
 * you.
 *
 * Tokens are stored HASHED. A readable copy of this file's data tells an
 * attacker nothing it can replay, the same reason /etc/shadow holds
 * hashes rather than passwords. That also means a lost token cannot be
 * recovered, only revoked and reissued -- which is the correct trade.
 */

// ---- Configuration ---------------------------------------------------

// Every secret and key the endpoints need lives in ONE file on the web
// host, dashboard-config.php, one directory ABOVE this script (outside
// public_html on cPanel, next to dashboard-devices.json). It is never in
// the repo, so every endpoint file here can be uploaded exactly as it is,
// with nothing to fill in. Template: dashboard-config.php.example.
//
// An endpoint that still carries a real secret of its own (an older
// upload) keeps using it, so files can be replaced in any order.
// Files written by any endpoint are readable by this account only, and a
// fatal error goes to the host's log, never into a reply.
umask(0077);
@ini_set('display_errors', '0');

$DASH_CONFIG_FILE = dirname(__DIR__) . '/dashboard-config.php';
$DASH_CONFIG = is_file($DASH_CONFIG_FILE) ? (require $DASH_CONFIG_FILE) : [];
if (!is_array($DASH_CONFIG)) $DASH_CONFIG = [];

/** A value from dashboard-config.php, or $default when it isn't set. */
function dash_config(string $key, $default = '') {
    global $DASH_CONFIG;
    return array_key_exists($key, $DASH_CONFIG) ? $DASH_CONFIG[$key] : $default;
}

// THE master secret (config key master_secret). Generate one with:
// openssl rand -hex 32
$DASH_MASTER_SECRET = (string) dash_config('master_secret');

// Where the device registry lives. Same convention as sync.php's
// $DATA_FILE: one directory ABOVE this script, which on cPanel means
// outside public_html, so it isn't web-reachable even if .htaccess is
// ever lost. It holds hashes and labels, no replayable secrets, but
// there is no reason to serve it.
$DASH_DEVICES_FILE = dirname(__DIR__) . '/dashboard-devices.json';

// allow_master_secret in dashboard-config.php: set to false once every
// device has been re-paired and carries its own token. After that the
// master secret no longer authenticates anything, and a copy of it found
// in an old chat is inert. Leave it true until then, or you will lock
// yourself out of the server that issues the replacements.
$DASH_ALLOW_MASTER_SECRET = (bool) dash_config('allow_master_secret', true);

// ---- End of configuration --------------------------------------------

/** A secret that is actually set, rather than left on its placeholder. */
function dash_is_real_secret(?string $secret): bool {
    return is_string($secret) && $secret !== '' && strpos($secret, 'PUT-') !== 0;
}

/**
 * Which secret an endpoint should use: its own if it still carries one,
 * otherwise the shared one above. The per-file value becomes an override
 * nothing needs to use, so the endpoints can be uploaded untouched.
 */
function dash_master_secret(?string $local = null): string {
    global $DASH_MASTER_SECRET;
    if (dash_is_real_secret($local)) return (string) $local;
    return dash_is_real_secret($DASH_MASTER_SECRET) ? (string) $DASH_MASTER_SECRET : '';
}

/**
 * For each endpoint's "server not configured" guard, which must now pass
 * when the secret lives in auth.php rather than in that file.
 */
function dash_secret_configured(?string $local = null): bool {
    return dash_master_secret($local) !== '';
}

/**
 * Read the device registry. Returns the empty shape rather than failing,
 * so an endpoint still works on a server where nothing has been paired.
 */
function dash_devices_read(string $file): array {
    $empty = ['devices' => [], 'pending' => [], 'failures' => []];
    if (!is_file($file)) return $empty;
    $raw = file_get_contents($file);
    if ($raw === false || $raw === '') return $empty;
    $parsed = json_decode($raw, true);
    if (!is_array($parsed)) return $empty;
    return [
        'devices' => is_array($parsed['devices'] ?? null) ? $parsed['devices'] : [],
        'pending' => is_array($parsed['pending'] ?? null) ? $parsed['pending'] : [],
        'failures' => is_array($parsed['failures'] ?? null) ? $parsed['failures'] : [],
    ];
}

/**
 * Write the registry atomically: temp file then rename, the same way
 * sync.php writes the document. rename() is atomic, so a reader can never
 * catch a half-written file, and a crash mid-write leaves the previous
 * version intact rather than a truncated one.
 */
function dash_devices_write(string $file, array $store): bool {
    $tmp = $file . '.tmp';
    $json = json_encode($store, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
    if ($json === false) return false;
    if (file_put_contents($tmp, $json, LOCK_EX) === false) return false;
    @chmod($tmp, 0600);
    return rename($tmp, $file);
}

/** Constant-time lookup of a presented token among the live devices. */
function dash_find_device(array $devices, string $provided): ?array {
    $hash = hash('sha256', $provided);
    $found = null;
    // Every row is compared even after a match, so the time taken says
    // nothing about WHICH device matched or how early in the list it sat.
    foreach ($devices as $device) {
        $stored = (string) ($device['hash'] ?? '');
        if ($stored !== '' && hash_equals($stored, $hash) && empty($device['revoked'])) {
            $found = $device;
        }
    }
    return $found;
}

/**
 * Note that a device was used, for the "last seen" column in Settings --
 * the one thing that makes a device list worth having, since a row you
 * don't recognise is only alarming if you can see it is still active.
 *
 * Throttled to once every ten minutes per device, and skipped entirely if
 * the lock is already held: sync polls often, and a registry write per
 * request would be pure IO for a timestamp nobody reads at that
 * resolution. LOCK_NB rather than waiting, because a missed timestamp is
 * worth less than a blocked request.
 */
function dash_touch_device(string $file, string $id): void {
    $lock = @fopen($file . '.lock', 'c');
    if ($lock === false) return;
    if (!flock($lock, LOCK_EX | LOCK_NB)) { fclose($lock); return; }
    $store = dash_devices_read($file);
    $now = time();
    $changed = false;
    foreach ($store['devices'] as &$device) {
        if (($device['id'] ?? '') !== $id) continue;
        $last = strtotime((string) ($device['lastSeen'] ?? '')) ?: 0;
        if ($now - $last >= 600) { $device['lastSeen'] = gmdate('c', $now); $changed = true; }
        break;
    }
    unset($device);
    if ($changed) dash_devices_write($file, $store);
    flock($lock, LOCK_UN);
    fclose($lock);
}

/**
 * Count a refused sign-in: a secret was sent and it was wrong (requests with
 * no secret at all are only bots, and are left out). Counts only: it never
 * blocks anyone, because the home devices and the NAS share one address, so a
 * stale secret on one would shut out the rest. The secret is never recorded.
 *
 * One line per day, endpoint, address and kind, with a count, so a device
 * asking every 15 seconds with a dead token stays one line. Kept 60 days, 500
 * lines at most. Skipped if the file is busy or unwritable: a missed count is
 * worth less than a held-up or failed reply.
 */
function dash_note_refusal(string $kind): void {
    if (PHP_SAPI === 'cli') return;
    $fh = @fopen(dirname(__DIR__) . '/dashboard-refused.json', 'c+');
    if ($fh === false) return;
    if (!flock($fh, LOCK_EX | LOCK_NB)) { fclose($fh); return; }
    $rows = json_decode((string) stream_get_contents($fh), true);
    if (!is_array($rows)) $rows = [];
    $oldest = gmdate('Y-m-d', time() - 60 * 86400);
    $rows = array_filter($rows, function ($r) use ($oldest) {
        return is_array($r) && (string) ($r['day'] ?? '') >= $oldest;
    });
    $day = gmdate('Y-m-d');
    $name = dash_plain(basename((string) ($_SERVER['SCRIPT_NAME'] ?? '')), 40);
    $ip = dash_plain((string) ($_SERVER['REMOTE_ADDR'] ?? ''), 45);
    $key = "{$day} {$name} {$ip} {$kind}";
    $now = gmdate('c');
    $row = is_array($rows[$key] ?? null) ? $rows[$key]
        : ['day' => $day, 'endpoint' => $name, 'ip' => $ip, 'kind' => $kind, 'count' => 0, 'first' => $now];
    $row['count'] = (int) ($row['count'] ?? 0) + 1;
    $row['last'] = $now;
    $row['ua'] = dash_plain((string) ($_SERVER['HTTP_USER_AGENT'] ?? ''), 120);
    unset($rows[$key]); // newest last, so the cap drops the stalest
    $rows[$key] = $row;
    $json = json_encode(array_slice($rows, -500, null, true), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
    if ($json !== false) {
        rewind($fh);
        ftruncate($fh, 0);
        fwrite($fh, $json);
        fflush($fh);
    }
    flock($fh, LOCK_UN);
    fclose($fh);
}

/**
 * The one call every endpoint makes. Returns ['ok'=>bool, 'via'=>string,
 * 'label'=>string] -- `via` is reported so a log or an error can say
 * whether a request arrived on the shared secret or a device's own token,
 * which is the difference between "working" and "migrated".
 */
function dash_authorise(string $provided, ?string $localSecret = null): array {
    global $DASH_DEVICES_FILE, $DASH_ALLOW_MASTER_SECRET;
    if ($provided === '') return ['ok' => false, 'via' => 'none', 'label' => ''];

    $masterSecret = dash_master_secret($localSecret);

    // hash_equals compares in constant time, so a wrong secret can't be
    // recovered by timing how long the rejection takes.
    if ($DASH_ALLOW_MASTER_SECRET && $masterSecret !== '' && hash_equals($masterSecret, $provided)) {
        return ['ok' => true, 'via' => 'master', 'label' => 'shared secret'];
    }

    $store = dash_devices_read($DASH_DEVICES_FILE);
    $device = dash_find_device($store['devices'], $provided);
    if ($device === null) {
        dash_note_refusal('sync');
        return ['ok' => false, 'via' => 'none', 'label' => ''];
    }

    dash_touch_device($DASH_DEVICES_FILE, (string) $device['id']);
    return ['ok' => true, 'via' => 'device', 'id' => (string) $device['id'], 'label' => (string) ($device['label'] ?? 'a device')];
}

// ---- Lockdown and watch list -----------------------------------------
//
// Runs as soon as any endpoint loads this file, before that endpoint does
// anything, so it covers every one of them whichever secret it checks,
// including the ones that need no secret (pair.php redeem) or have their
// own (agent-write.php, claude-test.php, telegram-bot.php, health.php).
//
//   LOCK   While the file $DASH_LOCK_FILE exists, every endpoint answers
//          423 {"locked":true} and touches nothing. Nothing in this code
//          can remove that file: the owner deletes it in the hosting
//          control panel's file manager.
//   WATCH  dashboard-watch.php (beside dashboard-config.php, host only,
//          template: dashboard-watch.php.example) lists credentials and
//          paths that nothing real uses. Using one sends an alert, and
//          sets the lock when the entry is tier 2 or 3. Without that file
//          nothing is watched and everything behaves as before.
//
// lockdown.php defines DASH_LOCK_EXEMPT so it can still report the state.
$DASH_LOCK_FILE = dirname(__DIR__) . '/dashboard-LOCKED';
$DASH_WATCH_FILE = dirname(__DIR__) . '/dashboard-watch.php';
$DASH_WATCH_STATE_FILE = dirname(__DIR__) . '/dashboard-watch-state.json';
$DASH_WATCH_LOG_FILE = dirname(__DIR__) . '/dashboard-watch.log';

// Origins that may read a lockdown reply (the app has to see the 423 to
// explain it). The same list every endpoint carries.
$DASH_LOCK_ORIGINS = ['https://philgewhite-maker.github.io', 'http://localhost:8743', 'http://localhost:5173'];

/** The watch list, with 'state' => ok | missing | broken. Never throws. */
function dash_watch(): array {
    global $DASH_WATCH_FILE;
    static $watch = null;
    if ($watch !== null) return $watch;
    if (!is_file($DASH_WATCH_FILE)) return $watch = ['state' => 'missing'];
    try {
        $loaded = require $DASH_WATCH_FILE;
    } catch (Throwable $e) { // a typo in that file must not take every endpoint down
        $loaded = null;
    }
    if (!is_array($loaded)) {
        error_log('dashboard-watch.php could not be read, so nothing is being watched');
        return $watch = ['state' => 'broken'];
    }
    $loaded['state'] = 'ok';
    return $watch = $loaded;
}

function dash_lock_active(): bool {
    global $DASH_LOCK_FILE;
    clearstatcache(true, $DASH_LOCK_FILE);
    return file_exists($DASH_LOCK_FILE);
}

/** Sets the lock. The first reason is kept. True when locked afterwards. */
function dash_lock_set(string $by): bool {
    global $DASH_LOCK_FILE;
    if (dash_lock_active()) return true;
    $fh = @fopen($DASH_LOCK_FILE, 'x');
    if ($fh !== false) {
        fwrite($fh, json_encode(['at' => gmdate('c'), 'by' => $by]) . "\n"
            . "Delete this file to unlock the dashboard, after checking why it was set.\n");
        fclose($fh);
    }
    return dash_lock_active();
}

/** One line of plain text, safe to put in a log, an email or a message. */
function dash_plain(string $text, int $max = 160): string {
    return substr(trim((string) preg_replace('/[^\x20-\x7E]+/', ' ', $text)), 0, $max);
}

/**
 * Whether an alert for this id may go out now. Tier 1 is noisy by nature,
 * so it gets one alert per id every 6 hours and 6 an hour in total; tiers
 * 2 and 3 get one per id every 10 minutes and are never held back by tier
 * 1. If the state file can't be used, tiers 2 and 3 still alert.
 */
function dash_alert_due(string $id, int $tier): bool {
    global $DASH_WATCH_STATE_FILE;
    $fh = @fopen($DASH_WATCH_STATE_FILE, 'c+');
    if ($fh === false || !flock($fh, LOCK_EX)) return $tier >= 2;
    $now = time();
    $state = json_decode((string) stream_get_contents($fh), true);
    $sent = is_array($state) && is_array($state['sent'] ?? null) ? $state['sent'] : [];
    $sent = array_values(array_filter($sent, function ($s) use ($now) {
        return is_array($s) && (int) ($s['t'] ?? 0) > $now - 21600;
    }));
    $gap = $tier >= 2 ? 600 : 21600;
    $due = true;
    $lowLastHour = 0;
    foreach ($sent as $s) {
        if (($s['id'] ?? '') === $id && (int) $s['t'] > $now - $gap) $due = false;
        if ((int) ($s['tier'] ?? 1) < 2 && (int) $s['t'] > $now - 3600) $lowLastHour++;
    }
    if ($tier < 2 && $lowLastHour >= 6) $due = false;
    if ($due) {
        $sent[] = ['id' => $id, 'tier' => $tier, 't' => $now];
        ftruncate($fh, 0);
        rewind($fh);
        fwrite($fh, (string) json_encode(['sent' => $sent]));
        fflush($fh);
    }
    flock($fh, LOCK_UN);
    fclose($fh);
    return $due;
}

/** Telegram first, email as well for tier 2 and 3 or when Telegram fails. */
function dash_alert_send(string $text, int $tier): array {
    $alert = dash_watch()['alert'] ?? [];
    $out = ['telegram' => null, 'email' => null];
    $bot = (string) ($alert['telegram_bot_token'] ?? '');
    $chat = (string) ($alert['telegram_chat_id'] ?? '');
    if (dash_is_real_secret($bot) && dash_is_real_secret($chat)) {
        $ctx = stream_context_create(['http' => [
            'method' => 'POST', 'header' => "Content-Type: application/json\r\n",
            'content' => json_encode(['chat_id' => $chat, 'text' => $text]),
            'ignore_errors' => true, 'timeout' => 6,
        ]]);
        $base = (string) ($alert['telegram_api'] ?? 'https://api.telegram.org'); // overridden by the test harness
        $reply = json_decode((string) @file_get_contents("{$base}/bot{$bot}/sendMessage", false, $ctx), true);
        $out['telegram'] = is_array($reply) && !empty($reply['ok']);
    }
    $to = (string) ($alert['email_to'] ?? '');
    if (dash_is_real_secret($to) && ($tier >= 2 || $out['telegram'] !== true)) {
        $from = (string) ($alert['email_from'] ?? '');
        $out['email'] = @mail($to, 'Dashboard security alert', $text, dash_is_real_secret($from) ? "From: {$from}" : '');
    }
    return $out;
}

/**
 * A watched thing was used: log it, lock if its tier calls for it, then
 * alert. The lock comes first, so a slow or blocked alert can't delay it.
 */
function dash_watch_hit(array $entry, string $what): void {
    global $DASH_WATCH_LOG_FILE;
    ignore_user_abort(true); // hanging up must not cancel the alert
    $id = dash_plain((string) ($entry['id'] ?? 'unnamed'), 40);
    $tier = max(1, min(3, (int) ($entry['tier'] ?? 1)));
    $lockNote = 'Not locked (this one only alerts).';
    $wasLocked = dash_lock_active();
    if ($tier >= 2 && ($entry['lock'] ?? true) !== false) {
        $lockNote = dash_lock_set("watch {$id}") ? 'The web host is now LOCKED.' : 'LOCKING FAILED: act by hand now.';
    }
    $ip = dash_plain((string) ($_SERVER['REMOTE_ADDR'] ?? ''), 45);
    $agent = dash_plain((string) ($_SERVER['HTTP_USER_AGENT'] ?? ''), 120);
    @file_put_contents($DASH_WATCH_LOG_FILE, json_encode([
        'ts' => gmdate('c'), 'id' => $id, 'tier' => $tier, 'what' => dash_plain($what), 'ip' => $ip, 'ua' => $agent,
    ]) . "\n", FILE_APPEND | LOCK_EX);
    // Locking is always worth a message, whatever was sent a minute ago.
    if (dash_alert_due($id, $tier) || (!$wasLocked && dash_lock_active())) {
        dash_alert_send("Dashboard alert, tier {$tier}, {$id}\n" . dash_plain($what) . "\n{$lockNote}\n"
            . 'At ' . gmdate('Y-m-d H:i:s') . " UTC, from {$ip}\n{$agent}", $tier);
    }
}

function dash_gate_reply(int $code, array $body): void {
    $origin = (string) ($_SERVER['HTTP_ORIGIN'] ?? '');
    global $DASH_LOCK_ORIGINS;
    if ($origin !== '' && in_array($origin, $DASH_LOCK_ORIGINS, true)) {
        header('Access-Control-Allow-Origin: ' . $origin);
        header('Vary: Origin');
    }
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    http_response_code($code);
    echo json_encode($body);
    exit;
}

/** Endpoints the app really uses: never treated as watched by bare name. */
const DASH_REAL_ENDPOINTS = ['sync.php', 'records.php', 'files.php', 'commands.php', 'pair.php', 'agent-write.php',
    'ai-runs.php', 'claude-test.php', 'gemini-transcribe.php', 'google-token.php', 'health.php', 'ics-proxy.php',
    'image-proxy.php', 'lockdown.php', 'notion.php', 'product-image-proxy.php', 'recipe-fetch.php',
    'sync-connections.php', 'telegram-bot.php'];

function dash_gate(): void {
    if (PHP_SAPI === 'cli') return; // cron jobs are the owner's own
    $watch = dash_watch();
    $script = (string) ($_SERVER['SCRIPT_NAME'] ?? '');
    $name = basename($script);

    // A watched path: a bare file name, or a full path from the site root
    // (starting with /) when a real endpoint elsewhere has the same name.
    $endpoints = is_array($watch['endpoints'] ?? null) ? $watch['endpoints'] : [];
    $entry = $endpoints[$script] ?? (in_array($name, DASH_REAL_ENDPOINTS, true) ? null : ($endpoints[$name] ?? null));
    if (is_array($entry)) {
        dash_watch_hit($entry, 'Request to ' . $name . ' (' . ($_SERVER['REQUEST_METHOD'] ?? '') . ')');
        dash_gate_reply(401, ['error' => 'Bad or missing sync secret']);
    }

    // A watched credential, in any header or parameter an endpoint reads one from.
    $tokens = is_array($watch['tokens'] ?? null) ? $watch['tokens'] : [];
    if ($tokens) {
        $bearer = (string) ($_SERVER['HTTP_AUTHORIZATION'] ?? ($_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? ''));
        $given = [
            $_SERVER['HTTP_X_SYNC_SECRET'] ?? '', $_SERVER['HTTP_X_AGENT_SECRET'] ?? '',
            $_SERVER['HTTP_X_CLAUDE_TEST_SECRET'] ?? '', $_SERVER['HTTP_X_LOCKDOWN_SECRET'] ?? '',
            $_SERVER['HTTP_X_TELEGRAM_BOT_API_SECRET_TOKEN'] ?? '',
            preg_replace('/^Bearer\s+/i', '', $bearer), $_GET['secret'] ?? '', $_GET['token'] ?? '',
        ];
        foreach ($given as $g) {
            if (!is_string($g) || $g === '') continue;
            $entry = $tokens[hash('sha256', $g)] ?? null;
            if (!is_array($entry)) continue;
            dash_watch_hit($entry, 'Watched credential used on ' . $name);
            dash_gate_reply(401, ['error' => 'Bad or missing sync secret']);
        }
    }

    if (defined('DASH_LOCK_EXEMPT') || !dash_lock_active()) return;
    // The endpoint's own preflight reply does nothing but send headers, and
    // without it the browser would hide the 423 below from the app.
    if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') return;
    dash_gate_reply(423, [
        'locked' => true,
        'error' => 'The server is locked. Nothing is read or written until its owner unlocks it.',
    ]);
}
dash_gate();
