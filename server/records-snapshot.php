<?php
// Upload this file as it is, next to records.php. It holds no secrets.
declare(strict_types=1);

/**
 * Nightly snapshot of the dashboard's data, for cPanel cron.
 *
 * Copies the record store (dashboard-store.sqlite) with SQLite's own
 * VACUUM INTO -- a consistent copy even while devices are writing -- and
 * the whole-document file (dashboard-data.json) beside it, into a dated
 * folder outside public_html, and keeps the last 14 days.
 *
 * Runs from the command line only (cron), never over the web: a web
 * request gets a 404 and nothing happens.
 *
 * cPanel -> Cron Jobs -> Add New Cron Job, "Once Per Day", command:
 *   /usr/local/bin/php /home/<cpanel-user>/public_html/records-snapshot.php >> /home/<cpanel-user>/dashboard-snapshots/cron.log 2>&1
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

const KEEP_DAYS = 14;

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

if (!is_dir($outDir) && !mkdir($outDir, 0700, true)) {
    snap_log("FAILED: could not create {$outDir}");
    exit(1);
}
@chmod($outDir, 0700);

$stamp = gmdate('Y-m-d');
$ok = true;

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
        if (!rename($part, $dest)) throw new RuntimeException('could not move the copy into place');
        snap_log("store copied: {$dest} ({$rows} rows, " . filesize($dest) . ' bytes)');
    } catch (Throwable $e) {
        $ok = false;
        snap_log('FAILED store copy: ' . $e->getMessage());
    }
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
}

// Keep the last KEEP_DAYS days of snapshots. Not after a failed run: 14 days
// of failures would otherwise end with no snapshot at all.
if (!$ok) {
    snap_log('old snapshots kept, because this run failed');
    exit(1);
}
$cutoff = gmdate('Y-m-d', time() - KEEP_DAYS * 86400);
foreach (glob($outDir . '/dashboard-*-????-??-??.*') ?: [] as $f) {
    if (preg_match('/-(\d{4}-\d{2}-\d{2})\.(sqlite|json)$/', $f, $m) && $m[1] < $cutoff) {
        @unlink($f);
        snap_log('removed old snapshot ' . basename($f));
    }
}

exit(0);
