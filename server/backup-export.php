<?php
// Upload this file as it is, next to sync.php.
declare(strict_types=1);

/**
 * Full export of the document and the record store as one download.
 *   GET ?from=<YYYY-MM-DD>   header X-Sync-Secret
 */
require_once __DIR__ . '/auth.php';

header('Content-Type: application/json');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

// Switched off: nightly copies are made by records-snapshot.php on the host,
// and nothing is served from here.
http_response_code(401);
echo json_encode(['error' => 'Bad or missing sync secret']);
