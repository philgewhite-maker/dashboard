<?php
// Upload this file as it is. Its secrets and keys come from dashboard-config.php
// on the web host (see auth.php), so older notes below about filling in values
// in this file no longer apply.
declare(strict_types=1);

/**
 * Per-record store for the whole dashboard -- the successor to keeping
 * everything in one JSON document (sync.php). Each record (a task, a trip, a
 * day of health data, one pref) is its own row with its own revision, so two
 * devices editing different records never conflict, a delete is a real
 * tombstone that reaches every device, and a device only downloads what
 * changed since it last asked.
 *
 * ADDITIVE: sync.php is untouched and stays the source of truth until the
 * client flips a collection over (js/sync/recordsync.js). Uploading this file
 * changes nothing for a client that doesn't know about it.
 *
 * MULTI-USER READY: every row carries a user_id, and that id comes ONLY from
 * the credential presented -- never from the request body. The master secret
 * and every device paired so far belong to user "owner"; a device row in
 * dashboard-devices.json can carry a "userId" to belong to someone else.
 * Every query below is scoped by that one value, which is the whole of the
 * isolation guarantee.
 *
 * The server never looks inside `data`: it's whatever the client sent,
 * normally an AES-GCM envelope (js/cryptobox.js), so this file stores
 * ciphertext and can't leak content even to someone holding the DB file.
 *
 * SAFETY (Dec 2026, after a device with a part-empty copy deleted most
 * records on 9 Dec):
 *   - Every accepted write first copies the row it replaces into `history`,
 *     so a delete keeps the last data (soft delete) and every edit can be
 *     undone. Pulls are unchanged: a deleted row still comes back as
 *     deleted:true with no data.
 *   - Bulk deletes are refused: if one device's deletes of one collection,
 *     in this batch plus its last 10 minutes, come to more than 5 rows AND
 *     more than 10% of that collection's live rows, those deletes are not
 *     applied and each gets {ok:false, refused:true, error}.
 *   - Restore: ?action=history / ?action=deleted to look, POST
 *     ?action=undelete to put rows back as a new revision every device pulls.
 *
 *   GET  ?ping                  -> {ok, version, user}
 *   GET  ?since=<seq>[&limit=n] -> {seq, more, changes:[{coll,id,rev,deleted,updatedAt,data}]}
 *   POST {writes:[{coll,id,rev,data}|{coll,id,rev,deleted:true}]}
 *                               -> {seq, results:[{coll,id,ok,rev} | {coll,id,ok:false,conflict:{rev,deleted,updatedAt,data}}]}
 *
 *   GET  ?action=history&coll=&id=     -> {coll,id,current:{...}|null, versions:[{rev,deleted,updatedAt,replacedAt,data}]}
 *   GET  ?action=deleted[&since=ISO][&coll=]
 *                               -> {rows:[{coll,id,rev,deletedAt,lastRev,data}]} (data = last live copy)
 *   POST ?action=undelete {coll, ids:[...]}
 *                               -> {seq, results:[{coll,id,ok,rev} | {coll,id,ok:false,error}]}
 *
 * A write is accepted only if its `rev` matches the row's current revision
 * (0 for a row that doesn't exist yet) -- the same rule sync.php and
 * sync-connections.php use, applied per row instead of per document.
 *
 * Needs PHP's pdo_sqlite (standard on cPanel hosts). Upload next to
 * sync.php; no configuration needed -- it reuses auth.php.
 */

// ---- Configuration ---------------------------------------------------

// Leave as a placeholder to use auth.php's master secret and device tokens,
// the same convention as sync-connections.php.
require_once __DIR__ . '/auth.php'; // loads dashboard-config.php
// The shared secret lives in dashboard-config.php (see auth.php); leave this empty.
$SECRET = '';

// One directory ABOVE this script: outside public_html on cPanel, so the
// database is never web-reachable even if .htaccess is lost.
$STORE_FILE = dirname(__DIR__) . '/dashboard-store.sqlite';

// Must match sync.php's own $ALLOWED_ORIGINS.
$ALLOWED_ORIGINS = [
    'https://philgewhite-maker.github.io',
    'http://localhost:8743',
];

// ---- End of configuration --------------------------------------------

const RECORDS_VERSION = 2;
// Bulk-delete guard: more than this many deletes of one collection by one
// device within the window, AND more than BULK_DELETE_SHARE of its live rows.
const BULK_DELETE_MIN = 5;
const BULK_DELETE_SHARE = 0.10;
const BULK_DELETE_WINDOW_S = 600;
// History: versions kept per row, and how long superseded versions stay.
// The last live copy of a DELETED row is kept however old it is.
const HISTORY_PER_ROW = 20;
const HISTORY_DAYS = 30;
const MAX_WRITES = 500;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_PAGE = 1000;
const MAX_PAGE = 5000;

if (!defined('RECORDS_NO_MAIN')) {
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    if ($origin !== '' && in_array($origin, $ALLOWED_ORIGINS, true)) {
        header('Access-Control-Allow-Origin: ' . $origin);
        header('Vary: Origin');
    }
    header('Access-Control-Allow-Headers: Content-Type, X-Sync-Secret');
    header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
    header('Access-Control-Max-Age: 86400');
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
        http_response_code(204);
        exit;
    }
}

function rec_fail(int $code, string $message): void {
    http_response_code($code);
    echo json_encode(['error' => $message]);
    exit;
}

function rec_valid_coll(string $c): bool {
    return preg_match('/^[A-Za-z0-9_]{1,64}$/', $c) === 1;
}

// Ids are app-issued uid()s, ISO dates (health rows), or pref names.
function rec_valid_id(string $id): bool {
    return preg_match('/^[A-Za-z0-9_.:-]{1,200}$/', $id) === 1;
}

/**
 * Which user a credential belongs to. Master secret -> "owner". A device
 * token -> that device's "userId", or "owner" for every device paired before
 * users existed. Returns null when the credential is not valid at all.
 */
function rec_user_for(string $provided, ?string $localSecret): ?string {
    global $DASH_DEVICES_FILE;
    $auth = dash_authorise($provided, $localSecret);
    if (!$auth['ok']) return null;
    if ($auth['via'] === 'master') return 'owner';
    $device = dash_find_device(dash_devices_read($DASH_DEVICES_FILE)['devices'], $provided);
    $user = is_array($device) ? (string) ($device['userId'] ?? '') : '';
    if ($user === '') return 'owner';
    return preg_match('/^[A-Za-z0-9_-]{1,64}$/', $user) === 1 ? $user : null;
}

function rec_open(string $file): PDO {
    $pdo = new PDO('sqlite:' . $file, null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    @chmod($file, 0600);
    // WAL lets readers carry on while one writer commits; busy_timeout makes
    // a second writer wait its turn instead of failing straight away.
    $pdo->exec('PRAGMA journal_mode = WAL');
    $pdo->exec('PRAGMA busy_timeout = 5000');
    $pdo->exec('PRAGMA synchronous = NORMAL');
    $pdo->exec('CREATE TABLE IF NOT EXISTS records (
        user_id TEXT NOT NULL,
        coll TEXT NOT NULL,
        id TEXT NOT NULL,
        rev INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        data TEXT,
        PRIMARY KEY (user_id, coll, id)
    )');
    $pdo->exec('CREATE INDEX IF NOT EXISTS records_by_seq ON records (user_id, seq)');
    // One global counter: every write takes the next number, so "everything
    // after N" is a single indexed range scan for a pull.
    $pdo->exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)');
    $pdo->exec("INSERT OR IGNORE INTO meta (k, v) VALUES ('seq', 0)");
    // Every version a write replaced (soft delete + undo). `device` is a
    // short hash of the credential, never the credential itself.
    $pdo->exec("CREATE TABLE IF NOT EXISTS history (
        user_id TEXT NOT NULL,
        coll TEXT NOT NULL,
        id TEXT NOT NULL,
        rev INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        data TEXT,
        replaced_at TEXT NOT NULL,
        replaced_by TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (user_id, coll, id, rev)
    )");
    $pdo->exec('CREATE INDEX IF NOT EXISTS history_by_time ON history (replaced_at)');
    // Deletes per device, for the 10-minute bulk-delete window.
    $pdo->exec('CREATE TABLE IF NOT EXISTS delete_log (
        user_id TEXT NOT NULL,
        device TEXT NOT NULL,
        coll TEXT NOT NULL,
        at INTEGER NOT NULL,
        n INTEGER NOT NULL,
        refused INTEGER NOT NULL DEFAULT 0
    )');
    $pdo->exec('CREATE INDEX IF NOT EXISTS delete_log_by_device ON delete_log (user_id, device, coll, at)');
    return $pdo;
}

function rec_current_seq(PDO $pdo): int {
    return (int) $pdo->query("SELECT v FROM meta WHERE k = 'seq'")->fetchColumn();
}

function rec_row_out(array $r): array {
    return [
        'coll' => $r['coll'],
        'id' => $r['id'],
        'rev' => (int) $r['rev'],
        'deleted' => (bool) $r['deleted'],
        'updatedAt' => $r['updated_at'],
        'data' => $r['data'] === null ? null : json_decode($r['data']),
    ];
}

/** Changes for one user after `since`, oldest first, one page at a time. */
function rec_changes(PDO $pdo, string $user, int $since, int $limit): array {
    $limit = max(1, min(MAX_PAGE, $limit));
    // Both reads below must see the same snapshot: otherwise a write
    // committed between them could move the counter past a row this page
    // never saw, and that change would be skipped for good.
    $pdo->exec('BEGIN');
    try {
        $out = rec_changes_in_snapshot($pdo, $user, $since, $limit);
        $pdo->exec('COMMIT');
        return $out;
    } catch (Throwable $e) {
        $pdo->exec('ROLLBACK');
        throw $e;
    }
}

function rec_changes_in_snapshot(PDO $pdo, string $user, int $since, int $limit): array {
    $st = $pdo->prepare('SELECT coll, id, rev, seq, deleted, updated_at, data FROM records
        WHERE user_id = :u AND seq > :s ORDER BY seq LIMIT :l');
    $st->bindValue(':u', $user);
    $st->bindValue(':s', $since, PDO::PARAM_INT);
    $st->bindValue(':l', $limit + 1, PDO::PARAM_INT);
    $st->execute();
    $rows = $st->fetchAll();
    $more = count($rows) > $limit;
    if ($more) array_pop($rows);
    // With nothing new, hand back the global counter: nothing of this user's
    // can sit below it any more, so the next pull starts from there.
    $seq = $rows ? (int) end($rows)['seq'] : max($since, rec_current_seq($pdo));
    return ['seq' => $seq, 'more' => $more, 'changes' => array_map('rec_row_out', $rows)];
}

/**
 * Apply a batch of writes for one user in a single transaction. Each write
 * succeeds or reports a conflict on its own; a conflict never blocks the
 * other writes in the batch.
 */
function rec_write(PDO $pdo, string $user, array $writes, string $device = ''): array {
    $pdo->exec('BEGIN IMMEDIATE');
    try {
        $refuse = rec_bulk_delete_check($pdo, $user, $device, $writes);
        $saveHist = rec_history_saver($pdo, $user, $device);
        $deletedBy = [];
        $get = $pdo->prepare('SELECT rev, deleted, updated_at, data FROM records WHERE user_id = :u AND coll = :c AND id = :i');
        $put = $pdo->prepare('INSERT INTO records (user_id, coll, id, rev, seq, deleted, updated_at, data)
            VALUES (:u, :c, :i, :r, :s, :d, :t, :data)
            ON CONFLICT (user_id, coll, id) DO UPDATE SET rev = excluded.rev, seq = excluded.seq,
            deleted = excluded.deleted, updated_at = excluded.updated_at, data = excluded.data');
        $bump = $pdo->prepare("UPDATE meta SET v = v + 1 WHERE k = 'seq'");
        $results = [];
        foreach ($writes as $w) {
            // The body is decoded with objects kept as objects, so an empty
            // {} in a record survives the round trip (assoc decoding would
            // turn it into [] and the record would come back changed).
            $w = is_object($w) ? (array) $w : (is_array($w) ? $w : []);
            $coll = (string) ($w['coll'] ?? '');
            $id = (string) ($w['id'] ?? '');
            if (!rec_valid_coll($coll) || !rec_valid_id($id) || !array_key_exists('rev', $w)) {
                $results[] = ['coll' => $coll, 'id' => $id, 'ok' => false, 'error' => 'invalid write'];
                continue;
            }
            $deleted = !empty($w['deleted']);
            if (!$deleted && !array_key_exists('data', $w)) {
                $results[] = ['coll' => $coll, 'id' => $id, 'ok' => false, 'error' => 'missing data'];
                continue;
            }
            $get->execute([':u' => $user, ':c' => $coll, ':i' => $id]);
            $cur = $get->fetch();
            $get->closeCursor();
            $curRev = $cur ? (int) $cur['rev'] : 0;
            if ((int) $w['rev'] !== $curRev) {
                $results[] = ['coll' => $coll, 'id' => $id, 'ok' => false, 'conflict' => [
                    'rev' => $curRev,
                    'deleted' => $cur ? (bool) $cur['deleted'] : false,
                    'updatedAt' => $cur ? $cur['updated_at'] : null,
                    'data' => ($cur && $cur['data'] !== null) ? json_decode($cur['data']) : null,
                ]];
                continue;
            }
            if ($deleted && isset($refuse[$coll])) {
                $results[] = ['coll' => $coll, 'id' => $id, 'ok' => false, 'refused' => true, 'error' => $refuse[$coll]];
                continue;
            }
            if ($cur) $saveHist($coll, $id, $curRev, $cur);
            if ($deleted && $cur && !(int) $cur['deleted']) $deletedBy[$coll] = ($deletedBy[$coll] ?? 0) + 1;
            $bump->execute();
            $seq = rec_current_seq($pdo);
            $now = gmdate('c');
            $put->execute([
                ':u' => $user, ':c' => $coll, ':i' => $id, ':r' => $curRev + 1, ':s' => $seq,
                ':d' => $deleted ? 1 : 0, ':t' => $now,
                ':data' => $deleted ? null : json_encode($w['data'], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
            ]);
            $results[] = ['coll' => $coll, 'id' => $id, 'ok' => true, 'rev' => $curRev + 1, 'updatedAt' => $now];
        }
        rec_log_deletes($pdo, $user, $device, $deletedBy, $refuse, $writes);
        rec_history_prune($pdo);
        $pdo->exec('COMMIT');
        return ['seq' => rec_current_seq($pdo), 'results' => $results];
    } catch (Throwable $e) {
        $pdo->exec('ROLLBACK');
        throw $e;
    }
}

/** Live (not deleted) rows of one collection for one user. */
function rec_live_count(PDO $pdo, string $user, string $coll): int {
    $st = $pdo->prepare('SELECT COUNT(*) FROM records WHERE user_id = :u AND coll = :c AND deleted = 0');
    $st->execute([':u' => $user, ':c' => $coll]);
    return (int) $st->fetchColumn();
}

/**
 * Which collections' deletes in this batch must be refused, with the
 * reason. Counts only deletes of rows that are live now, plus what this
 * device deleted of the same collection in the last 10 minutes.
 */
function rec_bulk_delete_check(PDO $pdo, string $user, string $device, array $writes): array {
    $want = [];
    $live = $pdo->prepare('SELECT 1 FROM records WHERE user_id = :u AND coll = :c AND id = :i AND deleted = 0');
    foreach ($writes as $w) {
        $w = is_object($w) ? (array) $w : (is_array($w) ? $w : []);
        if (empty($w['deleted'])) continue;
        $coll = (string) ($w['coll'] ?? '');
        $id = (string) ($w['id'] ?? '');
        if (!rec_valid_coll($coll) || !rec_valid_id($id)) continue;
        $live->execute([':u' => $user, ':c' => $coll, ':i' => $id]);
        if ($live->fetchColumn()) $want[$coll] = ($want[$coll] ?? 0) + 1;
        $live->closeCursor();
    }
    $refuse = [];
    $recent = $pdo->prepare('SELECT COALESCE(SUM(n), 0) FROM delete_log WHERE user_id = :u AND device = :d AND coll = :c AND at >= :t AND refused = 0');
    foreach ($want as $coll => $n) {
        $recent->execute([':u' => $user, ':d' => $device, ':c' => $coll, ':t' => time() - BULK_DELETE_WINDOW_S]);
        $already = (int) $recent->fetchColumn();
        $recent->closeCursor();
        $total = $n + $already;
        // The share is of what the collection held before these deletes.
        $base = rec_live_count($pdo, $user, $coll) + $already;
        if ($total > BULK_DELETE_MIN && $total > $base * BULK_DELETE_SHARE) {
            $refuse[$coll] = "Refused: deleting {$total} of {$base} {$coll} rows within 10 minutes looks like a device with a missing copy, not a real clean-up. Nothing was deleted.";
        }
    }
    return $refuse;
}

/** Copies the row a write is about to replace into history. */
function rec_history_saver(PDO $pdo, string $user, string $device): callable {
    $ins = $pdo->prepare('INSERT OR REPLACE INTO history (user_id, coll, id, rev, deleted, updated_at, data, replaced_at, replaced_by)
        VALUES (:u, :c, :i, :r, :d, :t, :data, :at, :by)');
    $trim = $pdo->prepare('DELETE FROM history WHERE user_id = :u AND coll = :c AND id = :i AND rev <= :r');
    return function (string $coll, string $id, int $rev, array $cur) use ($ins, $trim, $user, $device): void {
        $ins->execute([
            ':u' => $user, ':c' => $coll, ':i' => $id, ':r' => $rev, ':d' => (int) $cur['deleted'],
            ':t' => $cur['updated_at'], ':data' => $cur['data'], ':at' => gmdate('c'), ':by' => $device,
        ]);
        // Keep the newest HISTORY_PER_ROW versions of this row.
        $trim->execute([':u' => $user, ':c' => $coll, ':i' => $id, ':r' => $rev - HISTORY_PER_ROW]);
    };
}

function rec_log_deletes(PDO $pdo, string $user, string $device, array $deletedBy, array $refuse, array $writes): void {
    $ins = $pdo->prepare('INSERT INTO delete_log (user_id, device, coll, at, n, refused) VALUES (:u, :d, :c, :at, :n, :r)');
    foreach ($deletedBy as $coll => $n) $ins->execute([':u' => $user, ':d' => $device, ':c' => $coll, ':at' => time(), ':n' => $n, ':r' => 0]);
    foreach ($refuse as $coll => $why) {
        $n = 0;
        foreach ($writes as $w) { $w = is_object($w) ? (array) $w : (array) $w; if (!empty($w['deleted']) && ($w['coll'] ?? '') === $coll) $n++; }
        $ins->execute([':u' => $user, ':d' => $device, ':c' => $coll, ':at' => time(), ':n' => $n, ':r' => 1]);
    }
}

/**
 * Drops superseded versions older than HISTORY_DAYS, at most once a day.
 * The newest live copy of a row that is deleted now is always kept: that
 * is what an undelete puts back.
 */
function rec_history_prune(PDO $pdo, bool $force = false): void {
    $last = (int) ($pdo->query("SELECT v FROM meta WHERE k = 'history_pruned'")->fetchColumn() ?: 0);
    if (!$force && time() - $last < 86400) return;
    $cutoff = gmdate('c', time() - HISTORY_DAYS * 86400);
    $pdo->prepare("DELETE FROM history WHERE replaced_at < :cut AND NOT EXISTS (
        SELECT 1 FROM records r WHERE r.user_id = history.user_id AND r.coll = history.coll AND r.id = history.id AND r.deleted = 1
          AND history.rev = (SELECT MAX(h2.rev) FROM history h2 WHERE h2.user_id = history.user_id AND h2.coll = history.coll
                             AND h2.id = history.id AND h2.deleted = 0 AND h2.data IS NOT NULL))")->execute([':cut' => $cutoff]);
    $pdo->prepare('DELETE FROM delete_log WHERE at < :t')->execute([':t' => time() - 7 * 86400]);
    $pdo->exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('history_pruned', " . time() . ')');
}

function rec_hist_out(array $h): array {
    return [
        'rev' => (int) $h['rev'],
        'deleted' => (bool) $h['deleted'],
        'updatedAt' => $h['updated_at'],
        'replacedAt' => $h['replaced_at'],
        'data' => $h['data'] === null ? null : json_decode($h['data']),
    ];
}

/** Every kept version of one row, newest first, plus the row as it is now. */
function rec_history(PDO $pdo, string $user, string $coll, string $id): array {
    $cur = $pdo->prepare('SELECT coll, id, rev, seq, deleted, updated_at, data FROM records WHERE user_id = :u AND coll = :c AND id = :i');
    $cur->execute([':u' => $user, ':c' => $coll, ':i' => $id]);
    $row = $cur->fetch();
    $st = $pdo->prepare('SELECT rev, deleted, updated_at, data, replaced_at FROM history WHERE user_id = :u AND coll = :c AND id = :i ORDER BY rev DESC');
    $st->execute([':u' => $user, ':c' => $coll, ':i' => $id]);
    return ['coll' => $coll, 'id' => $id, 'current' => $row ? rec_row_out($row) : null, 'versions' => array_map('rec_hist_out', $st->fetchAll())];
}

/** Rows deleted since `since`, each with its last live copy (if kept). */
function rec_deleted(PDO $pdo, string $user, string $since, string $coll = ''): array {
    $sql = 'SELECT r.coll, r.id, r.rev, r.updated_at,
        (SELECT h.rev FROM history h WHERE h.user_id = r.user_id AND h.coll = r.coll AND h.id = r.id AND h.deleted = 0 AND h.data IS NOT NULL ORDER BY h.rev DESC LIMIT 1) AS last_rev,
        (SELECT h.data FROM history h WHERE h.user_id = r.user_id AND h.coll = r.coll AND h.id = r.id AND h.deleted = 0 AND h.data IS NOT NULL ORDER BY h.rev DESC LIMIT 1) AS last_data
        FROM records r WHERE r.user_id = :u AND r.deleted = 1 AND r.updated_at >= :s' . ($coll !== '' ? ' AND r.coll = :c' : '') . ' ORDER BY r.updated_at DESC LIMIT 5000';
    $st = $pdo->prepare($sql);
    $args = [':u' => $user, ':s' => $since];
    if ($coll !== '') $args[':c'] = $coll;
    $st->execute($args);
    return ['rows' => array_map(fn ($r) => [
        'coll' => $r['coll'], 'id' => $r['id'], 'rev' => (int) $r['rev'], 'deletedAt' => $r['updated_at'],
        'lastRev' => $r['last_rev'] === null ? null : (int) $r['last_rev'],
        'data' => $r['last_data'] === null ? null : json_decode($r['last_data']),
    ], $st->fetchAll())];
}

/** Puts deleted rows back from their last live copy, as a new revision. */
function rec_undelete(PDO $pdo, string $user, string $coll, array $ids, string $device = ''): array {
    $pdo->exec('BEGIN IMMEDIATE');
    try {
        $get = $pdo->prepare('SELECT rev, deleted, updated_at, data FROM records WHERE user_id = :u AND coll = :c AND id = :i');
        $last = $pdo->prepare('SELECT data FROM history WHERE user_id = :u AND coll = :c AND id = :i AND deleted = 0 AND data IS NOT NULL ORDER BY rev DESC LIMIT 1');
        $put = $pdo->prepare('UPDATE records SET rev = :r, seq = :s, deleted = 0, updated_at = :t, data = :data WHERE user_id = :u AND coll = :c AND id = :i');
        $bump = $pdo->prepare("UPDATE meta SET v = v + 1 WHERE k = 'seq'");
        $saveHist = rec_history_saver($pdo, $user, $device);
        $results = [];
        foreach ($ids as $id) {
            $id = (string) $id;
            if (!rec_valid_id($id)) { $results[] = ['coll' => $coll, 'id' => $id, 'ok' => false, 'error' => 'invalid id']; continue; }
            $get->execute([':u' => $user, ':c' => $coll, ':i' => $id]);
            $cur = $get->fetch();
            $get->closeCursor();
            if (!$cur) { $results[] = ['coll' => $coll, 'id' => $id, 'ok' => false, 'error' => 'no such row']; continue; }
            if (!(int) $cur['deleted']) { $results[] = ['coll' => $coll, 'id' => $id, 'ok' => false, 'error' => 'not deleted']; continue; }
            $last->execute([':u' => $user, ':c' => $coll, ':i' => $id]);
            $data = $last->fetchColumn();
            $last->closeCursor();
            if ($data === false || $data === null) { $results[] = ['coll' => $coll, 'id' => $id, 'ok' => false, 'error' => 'no copy kept']; continue; }
            $rev = (int) $cur['rev'];
            $saveHist($coll, $id, $rev, $cur);
            $bump->execute();
            $seq = rec_current_seq($pdo);
            $now = gmdate('c');
            $put->execute([':r' => $rev + 1, ':s' => $seq, ':t' => $now, ':data' => $data, ':u' => $user, ':c' => $coll, ':i' => $id]);
            $results[] = ['coll' => $coll, 'id' => $id, 'ok' => true, 'rev' => $rev + 1, 'updatedAt' => $now];
        }
        $pdo->exec('COMMIT');
        return ['seq' => rec_current_seq($pdo), 'results' => $results];
    } catch (Throwable $e) {
        $pdo->exec('ROLLBACK');
        throw $e;
    }
}

/** A short, stable, non-reversible name for the credential a request used. */
function rec_device_key(string $provided): string {
    return substr(hash('sha256', 'records-device|' . $provided), 0, 16);
}

if (defined('RECORDS_NO_MAIN')) return;

// ---- Request handling --------------------------------------------------

require_once __DIR__ . '/auth.php';
if (!dash_secret_configured($SECRET)) rec_fail(500, 'Server not configured: set master_secret in dashboard-config.php');
if (!extension_loaded('pdo_sqlite')) rec_fail(500, 'This host has no pdo_sqlite extension');

$provided = (string) ($_SERVER['HTTP_X_SYNC_SECRET'] ?? '');
$user = rec_user_for($provided, $SECRET);
if ($user === null) rec_fail(401, 'Bad or missing sync secret');
$device = rec_device_key($provided);
$action = (string) ($_GET['action'] ?? '');

try {
    $pdo = rec_open($STORE_FILE);
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
    if ($method === 'GET') {
        if (isset($_GET['ping'])) {
            echo json_encode(['ok' => true, 'version' => RECORDS_VERSION, 'user' => $user]);
            exit;
        }
        if ($action === 'history') {
            $coll = (string) ($_GET['coll'] ?? '');
            $id = (string) ($_GET['id'] ?? '');
            if (!rec_valid_coll($coll) || !rec_valid_id($id)) rec_fail(400, 'Need a valid coll and id');
            echo json_encode(rec_history($pdo, $user, $coll, $id), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
            exit;
        }
        if ($action === 'deleted') {
            $since = (string) ($_GET['since'] ?? gmdate('c', time() - HISTORY_DAYS * 86400));
            $coll = (string) ($_GET['coll'] ?? '');
            if ($coll !== '' && !rec_valid_coll($coll)) rec_fail(400, 'Bad coll');
            echo json_encode(rec_deleted($pdo, $user, $since, $coll), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
            exit;
        }
        $since = max(0, (int) ($_GET['since'] ?? 0));
        $limit = (int) ($_GET['limit'] ?? DEFAULT_PAGE);
        echo json_encode(rec_changes($pdo, $user, $since, $limit), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        exit;
    }
    if ($method !== 'POST') rec_fail(405, 'Use GET or POST');
    $raw = file_get_contents('php://input') ?: '';
    if (strlen($raw) > MAX_BODY_BYTES) rec_fail(413, 'Body too large');
    $body = json_decode($raw);
    if ($action === 'undelete') {
        $coll = is_object($body) ? (string) ($body->coll ?? '') : '';
        $ids = is_object($body) ? ($body->ids ?? null) : null;
        if (!rec_valid_coll($coll) || !is_array($ids) || !array_is_list($ids)) rec_fail(400, 'Expected {coll, ids:[...]}');
        if (count($ids) > MAX_WRITES) rec_fail(413, 'At most ' . MAX_WRITES . ' ids per request');
        echo json_encode(rec_undelete($pdo, $user, $coll, $ids, $device), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        exit;
    }
    $writes = is_object($body) ? ($body->writes ?? null) : null;
    if (!is_array($writes) || !array_is_list($writes)) rec_fail(400, 'Expected {writes:[...]}');
    if (count($writes) > MAX_WRITES) rec_fail(413, 'At most ' . MAX_WRITES . ' writes per request');
    echo json_encode(rec_write($pdo, $user, $writes, $device), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
} catch (Throwable $e) {
    rec_fail(500, 'Store error: ' . $e->getMessage());
}
