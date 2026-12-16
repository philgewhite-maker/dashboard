<?php
// Upload this file as it is, next to sync.php.
declare(strict_types=1);

/**
 * Device list for a lost phone: list, rename or revoke without the app.
 *   GET  ?action=list     POST ?action=revoke {id}     header X-Sync-Secret
 */
require_once __DIR__ . '/auth.php';

header('Content-Type: application/json');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

// Switched off: pair.php does this job for the app.
http_response_code(401);
echo json_encode(['error' => 'Bad or missing sync secret']);
