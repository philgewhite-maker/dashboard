<?php
// Upload this file as it is, next to records.php. It holds no secrets.
declare(strict_types=1);

/**
 * Nightly snapshot of the dashboard's data, for cPanel cron.
 *
 * Copies the record store (dashboard-store.sqlite) with SQLite's own
 * VACUUM INTO -- a consistent copy even while devices are writing -- and
 * the whole-document file (dashboard-data.json) beside it, into a folder
 * outside public_html, and keeps the last 14 days. Also:
 *   dashboard-connections-<date>/   every connection as it was that night
 *   dashboard-extras-<date>/        device list, sync format, health and Telegram logs
 *   dashboard-airuns-<date>.sqlite  the AI request log
 *   attachments/                    every attachment, kept 30 days after it
 *                                   goes missing from the live folder
 * Connections and attachments are hard links where the host allows it, so a
 * night costs almost no space: both are only ever replaced by renaming, which
 * leaves the linked copy as it was.
 *
 * ALL of this is on the same host as the originals. It covers a bad write or
 * a wrong delete, not losing the host: home-agent/backup/ is the copy elsewhere.
 *
 * A failed run, or a copy far smaller than the last one, sends an alert when
 * auth.php's alerts are set up.
 *
 * Runs from the command line only (cron), never over the web: a web
 * request gets a 404 and nothing happens.
 *
 * cPanel -> Cron Jobs -> Add New Cron Job, "Once Per Day", command:
 *   /usr/local/bin/php /home/<cpanel-user>/public_html/records-snapshot.php >> /home/<cpanel-user>/dashboard-snapshots.log 2>&1
 * (The log sits beside the snapshots folder, not in it: the folder doesn't
 * exist until the first run, and the shell opens the log before that.)
 *
 * Other uses, in the control panel's Terminal or over SSH:
 *   records-snapshot.php --list
 *       every snapshot, with how much it holds
 *   records-snapshot.php --restore <YYYY-MM-DD> store|document [earlier]
 *       puts that night's copy back. What is there now is moved aside, never
 *       deleted. Refuses unless the host has been locked for a minute, so
 *       nothing writes meanwhile. "earlier" takes the fuller copy set aside
 *       when a second run that day found much less.
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

const KEEP_DAYS = 14;
const KEEP_MISSING_FILES_DAYS = 30;
// Alert when a copy holds less than this share of the previous night's.
const SHRINK_SHARE = 0.80;

// Same files records.php and sync.php use: one folder above public_html.
$base = dirname(__DIR__);
$storeFile = $base . '/dashboard-store.sqlite';
$docFile = $base . '/dashboard-data.json';
$outDir = $base . '/dashboard-snapshots';

// Lets the test harness point the script at temporary files.
if (isset($argv[1]) && $argv[1] === '--base' && isset($argv[2])) {
    $base = rtrim($argv[2], '/\\');
    $storeFile = $base . '/dashboard-store.sqlite';
    $docFile = $base . '/dashboard-data.json';
    $outDir = $base . '/dashboard-snapshots';
}

function snap_log(string $msg): void {
    echo gmdate('c') . ' ' . $msg . PHP_EOL;
}

/** Live rows in a store file, or null if it can't be read. */
function snap_live_rows(string $path): ?int {
    try {
        $db = new PDO('sqlite:' . $path, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        return (int) $db->query('SELECT COUNT(*) FROM records WHERE deleted = 0')->fetchColumn();
    } catch (Throwable $e) {
        return null;
    }
}

$args = array_slice($argv ?? [], 1);
if (($args[0] ?? '') === '--base') $args = array_slice($args, 2);

if (($args[0] ?? '') === '--list') {
    foreach (glob($outDir . '/dashboard-store-*.sqlite*') ?: [] as $f) echo basename($f) . '  ' . (snap_live_rows($f) ?? 'UNREADABLE') . " records\n";
    foreach (glob($outDir . '/dashboard-data-*.json') ?: [] as $f) {
        $doc = json_decode((string) file_get_contents($f), true);
        echo basename($f) . '  ' . filesize($f) . ' bytes, revision ' . (is_array($doc) ? (int) ($doc['rev'] ?? 0) : 'UNREADABLE') . "\n";
    }
    foreach (glob($outDir . '/dashboard-connections-*', GLOB_ONLYDIR) ?: [] as $d) echo basename($d) . '  ' . count(glob($d . '/*.json') ?: []) . " connections\n";
    exit(0);
}

if (($args[0] ?? '') === '--restore') {
    $day = (string) ($args[1] ?? '');
    $what = (string) ($args[2] ?? '');
    $stop = function (string $why): void { snap_log('NOT restored: ' . $why); exit(1); };
    if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $day) || !in_array($what, ['store', 'document'], true)) $stop('use --restore <YYYY-MM-DD> store|document');
    if (!is_file($base . '/dashboard-LOCKED')) $stop("the host is not locked. Create an empty file {$base}/dashboard-LOCKED first");
    if (time() - (int) filemtime($base . '/dashboard-LOCKED') < 60) $stop('wait a minute after locking, so requests already running can finish, then run this again');
    $live = $what === 'store' ? $storeFile : $docFile;
    $from = $outDir . ($what === 'store' ? "/dashboard-store-{$day}.sqlite" : "/dashboard-data-{$day}.json");
    if ($what === 'store' && ($args[3] ?? '') === 'earlier') $from .= '.earlier';
    if (!is_file($from)) $stop("there is no {$from}");
    $new = $live . '.restoring';
    $aside = $live . '.before-restore-' . gmdate('Ymd-His');
    if (!@copy($from, $new)) $stop("could not copy {$from}");
    @chmod($new, 0600);
    $holds = '';
    if ($what === 'store') {
        // Further on than any device can have read: from the live store, or one an earlier restore set aside.
        $jump = 1000000;
        foreach (array_merge([$live], glob($live . '.before-restore-*') ?: []) as $f) {
            if (!is_file($f) || preg_match('/-(wal|shm)$/', $f)) continue;
            try {
                $old = new PDO('sqlite:' . $f, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
                $jump = max($jump, 1000000 + (int) $old->query("SELECT v FROM meta WHERE k = 'seq'")->fetchColumn());
            } catch (Throwable $e) { /* that one can't be read; the others still count */ }
            $old = null;
        }
        try {
            $db = new PDO('sqlite:' . $new, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
            if ((string) $db->query('PRAGMA integrity_check')->fetchColumn() !== 'ok') $stop('that snapshot is damaged');
            // Every device remembers how far it has read. Put every row past that
            // point, or devices would never fetch the older versions again.
            $db->exec('BEGIN IMMEDIATE');
            $db->exec("UPDATE records SET seq = seq + {$jump}");
            $db->exec("UPDATE meta SET v = v + {$jump} WHERE k = 'seq'");
            $db->exec('COMMIT');
            $holds = (int) $db->query('SELECT COUNT(*) FROM records WHERE deleted = 0')->fetchColumn() . ' records';
            $db = null;
        } catch (Throwable $e) {
            $stop($e->getMessage());
        }
    } else {
        $doc = json_decode((string) file_get_contents($new));
        if (!is_object($doc) || !isset($doc->rev) || !isset($doc->data)) $stop('that copy of the document is damaged');
        $now = is_file($live) ? json_decode((string) file_get_contents($live), true) : null;
        $doc->rev = max((int) $doc->rev, is_array($now) ? (int) ($now['rev'] ?? 0) : 0) + 1000; // a revision no device has seen
        $json = json_encode($doc);
        if ($json === false || file_put_contents($new, $json) === false) $stop('could not write the copy');
        $holds = filesize($new) . ' bytes';
    }
    foreach (['', '-wal', '-shm'] as $ext) {
        if (is_file($live . $ext) && !rename($live . $ext, $aside . $ext)) $stop("could not move {$live}{$ext} aside");
    }
    if (!rename($new, $live)) $stop("could not put the copy in place. What was there is {$aside}");
    snap_log("RESTORED {$what} from {$day}: {$holds}. What was there before is kept as " . basename($aside));
    exit(0);
}

/** Hard link, or a plain copy where links aren't allowed. */
function snap_link(string $from, string $to): bool {
    if (@link($from, $to)) return true;
    if (!@copy($from, $to . '.part')) return false;
    @chmod($to . '.part', 0600);
    @touch($to . '.part', (int) @filemtime($from));
    return rename($to . '.part', $to);
}

function snap_remove_dir(string $dir): void {
    foreach (glob($dir . '/*') ?: [] as $f) if (is_file($f)) @unlink($f);
    @rmdir($dir);
}

// The alerts in auth.php, if this host has that version. Loaded here, not in a
// function: auth.php's settings have to be globals.
if (is_file(__DIR__ . '/auth.php') && str_contains((string) file_get_contents(__DIR__ . '/auth.php'), 'function dash_alert_send')) {
    require_once __DIR__ . '/auth.php';
}

/** Sends one alert if this host can; never stops the run. */
function snap_alert(string $text): void {
    if (!function_exists('dash_alert_send')) return;
    try {
        $sent = dash_alert_send("Dashboard alert: nightly backup\n{$text}\nAt " . gmdate('Y-m-d H:i:s') . ' UTC', 2);
        snap_log('alert sent: ' . json_encode($sent));
    } catch (Throwable $e) {
        snap_log('alert failed: ' . $e->getMessage());
    }
}

if (!is_dir($outDir) && !mkdir($outDir, 0700, true)) {
    snap_log("FAILED: could not create {$outDir}");
    exit(1);
}
@chmod($outDir, 0700);

$stamp = gmdate('Y-m-d');
$ok = true;
// Half-made copies a failed night left behind.
foreach (glob($outDir . '/dashboard-*.part') ?: [] as $p) is_dir($p) ? snap_remove_dir($p) : @unlink($p);

if (is_file($storeFile)) {
    $dest = "{$outDir}/dashboard-store-{$stamp}.sqlite";
    $part = $dest . '.part'; // a re-run on the same day replaces $dest only once the new copy is good
    if (is_file($part)) @unlink($part);
    try {
        $pdo = new PDO('sqlite:' . $storeFile, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('PRAGMA busy_timeout = 10000');
        $st = $pdo->prepare('VACUUM INTO :dest');
        $st->execute([':dest' => $part]);
        @chmod($part, 0600);
        // Check the copy opens and has the records table.
        $check = new PDO('sqlite:' . $part, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        $rows = (int) $check->query('SELECT COUNT(*) FROM records')->fetchColumn();
        $check = null;
        $check = null;
        // A re-run after something was lost must not replace this morning's fuller copy.
        $fuller = is_file($dest) ? snap_live_rows($dest) : null;
        if ($fuller !== null && $fuller >= 10 && snap_live_rows($part) < $fuller * SHRINK_SHARE && !is_file($dest . '.earlier')) rename($dest, $dest . '.earlier');
        if (!rename($part, $dest)) throw new RuntimeException('could not move the copy into place');
        snap_log("store copied: {$dest} ({$rows} rows, " . filesize($dest) . ' bytes)');
    } catch (Throwable $e) {
        $ok = false;
        snap_log('FAILED store copy: ' . $e->getMessage());
    }
} elseif (glob($outDir . '/dashboard-store-*.sqlite')) {
    $ok = false;
    snap_log("FAILED: the store file {$storeFile} is GONE, though earlier nights had one");
} else {
    snap_log("no store file at {$storeFile}, skipped");
}

if (is_file($docFile)) {
    $dest = "{$outDir}/dashboard-data-{$stamp}.json";
    if (@copy($docFile, $dest . '.part') && @chmod($dest . '.part', 0600) && rename($dest . '.part', $dest)) {
        snap_log("document copied: {$dest} (" . filesize($dest) . ' bytes)');
    } else {
        $ok = false;
        snap_log('FAILED document copy');
    }
} elseif (glob($outDir . '/dashboard-data-*.json')) {
    $ok = false;
    snap_log("FAILED: the document {$docFile} is GONE, though earlier nights had one");
}

// The AI request log, the same way as the store.
$runsFile = $base . '/dashboard-ai-runs.sqlite';
if (is_file($runsFile)) {
    $dest = "{$outDir}/dashboard-airuns-{$stamp}.sqlite";
    try {
        if (is_file($dest . '.part')) @unlink($dest . '.part');
        $pdo = new PDO('sqlite:' . $runsFile, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('PRAGMA busy_timeout = 10000');
        $pdo->prepare('VACUUM INTO :dest')->execute([':dest' => $dest . '.part']);
        @chmod($dest . '.part', 0600);
        if (!rename($dest . '.part', $dest)) throw new RuntimeException('could not move the copy into place');
    } catch (Throwable $e) {
        $ok = false;
        snap_log('FAILED AI log copy: ' . $e->getMessage());
    }
}

// Every connection, as one folder per night.
$connDir = $base . '/dashboard-connections';
if (is_dir($connDir)) {
    $dest = "{$outDir}/dashboard-connections-{$stamp}";
    $part = $dest . '.part';
    if (is_dir($part)) snap_remove_dir($part);
    $n = 0;
    $good = @mkdir($part, 0700);
    foreach ($good ? (glob($connDir . '/*.json') ?: []) : [] as $f) {
        // One deleted while this runs is not a failure.
        if (snap_link($f, $part . '/' . basename($f))) $n++;
        elseif (is_file($f)) $good = false;
    }
    if ($good) {
        if (is_dir($dest)) snap_remove_dir($dest);
        $good = @rename($part, $dest);
    }
    if ($good) {
        snap_log("connections copied: {$dest} ({$n} files)");
    } else {
        $ok = false;
        snap_log('FAILED connections copy');
    }
}

// Small files that would otherwise be in no copy at all.
// (dashboard-config.php and dashboard-google.json are left out on purpose: they
// hold secrets, and are re-made rather than restored.)
$extras = ['dashboard-devices.json', 'dashboard-data.format', 'dashboard-agent-staging.json', 'health-data.jsonl', 'telegram-inbox.jsonl'];
$dest = "{$outDir}/dashboard-extras-{$stamp}";
if (!is_dir($dest)) @mkdir($dest, 0700);
foreach ($extras as $name) {
    if (!is_file("{$base}/{$name}")) continue;
    $to = "{$dest}/{$name}";
    if (@copy("{$base}/{$name}", $to . '.part') && @chmod($to . '.part', 0600) && rename($to . '.part', $to)) continue;
    $ok = false;
    snap_log("FAILED copy of {$name}");
}

// Attachments: one mirror, never overwritten (an id's bytes never change).
$fileDir = $base . '/dashboard-files';
if (is_dir($fileDir)) {
    $mirror = $outDir . '/attachments';
    if (!is_dir($mirror)) @mkdir($mirror, 0700);
    $new = 0;
    $gone = 0;
    foreach (glob($fileDir . '/*') ?: [] as $f) {
        $name = basename($f);
        if (!preg_match('/^[a-f0-9]{32}\.(bin|json)$/', $name) || is_file("{$mirror}/{$name}")) continue;
        if (snap_link($f, "{$mirror}/{$name}")) $new++;
        elseif (is_file($f)) { $ok = false; snap_log("FAILED copy of attachment {$name}"); }
    }
    $mirrored = array_filter(glob($mirror . '/*') ?: [], fn ($f) => !str_ends_with($f, '.gone') && !str_ends_with($f, '.part'));
    $missing = count(array_filter($mirrored, fn ($f) => !is_file($fileDir . '/' . basename($f))));
    // Many at once means the live folder was emptied. Then this mirror is the only copy: keep all of it.
    $emptied = $missing > 20 && $missing > count($mirrored) * 0.2;
    if ($emptied) {
        $ok = false;
        snap_log("FAILED: {$missing} of " . count($mirrored) . ' attachment files are gone from the live folder. Their copies are kept.');
    }
    foreach ($mirrored as $f) {
        $name = basename($f);
        $mark = "{$mirror}/{$name}.gone";
        if (is_file("{$fileDir}/{$name}")) { if (is_file($mark)) @unlink($mark); continue; }
        $gone++;
        if (!is_file($mark)) { touch($mark); continue; }
        if (!$emptied && (int) filemtime($mark) < time() - KEEP_MISSING_FILES_DAYS * 86400) { @unlink($f); @unlink($mark); }
    }
    snap_log("attachments: {$new} new, {$gone} no longer in the live folder");
}

// A copy much smaller than the one before means something was lost, not that
// the backup failed: say so while the good copies still exist.
$shrunk = [];
$count = function (string $what, string $path): ?int {
    if ($what === 'store') return snap_live_rows($path);
    return $what === 'data' ? (int) filesize($path) : count(glob($path . '/*.json') ?: []);
};
foreach (['store' => 'records', 'data' => 'bytes in the document', 'connections' => 'connections'] as $what => $unit) {
    $all = array_values(array_filter(glob("{$outDir}/dashboard-{$what}-????-??-??*") ?: [], fn ($f) => !str_ends_with($f, '.part') && !str_ends_with($f, '.earlier')));
    sort($all);
    $last = end($all);
    if (count($all) < 2 || !str_contains(basename($last), $stamp)) continue;
    $now = $count($what, $last);
    $before = $count($what, $all[count($all) - 2]);
    if ($now !== null && $before !== null && $before >= 10 && $now < $before * SHRINK_SHARE) $shrunk[] = "{$before} {$unit} the night before, {$now} now";
}
foreach ($shrunk as $s) snap_log("SHRUNK: {$s}");
if ($shrunk) snap_alert("Much less data than the last copy:\n" . implode("\n", $shrunk) . "\nIf you didn't clear it out yourself, see the data-loss runbook.");
if (!$ok) snap_alert('The run FAILED. See dashboard-snapshots.log on the host. Old copies are kept.');

// Keep the last KEEP_DAYS days of snapshots. Not after a failed run: 14 days
// of failures would otherwise end with no snapshot at all.
if (!$ok) {
    snap_log('old snapshots kept, because this run failed');
    exit(1);
}
// Nor after a big drop: the older copies are then the ones that matter. It
// compares with the night before, so pruning picks up again by itself.
if ($shrunk) {
    snap_log('old snapshots kept, because this copy is much smaller');
    exit(0);
}
$cutoff = gmdate('Y-m-d', time() - KEEP_DAYS * 86400);
foreach (glob($outDir . '/dashboard-*-????-??-??.*') ?: [] as $f) {
    if (preg_match('/-(\d{4}-\d{2}-\d{2})\.(sqlite|json)(\.earlier)?$/', $f, $m) && $m[1] < $cutoff) {
        @unlink($f);
        snap_log('removed old snapshot ' . basename($f));
    }
}
foreach (glob($outDir . '/dashboard-*-????-??-??', GLOB_ONLYDIR) ?: [] as $d) {
    if (preg_match('/-(\d{4}-\d{2}-\d{2})$/', $d, $m) && $m[1] < $cutoff) {
        snap_remove_dir($d);
        snap_log('removed old snapshot ' . basename($d));
    }
}

exit(0);
