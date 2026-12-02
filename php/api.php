<?php
header('Content-Type: application/json');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') { http_response_code(200); exit; }

// â”€â”€ Database config â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
$DB_HOST = 'localhost';
$DB_NAME = 'webapp';
$DB_USER = 'root';
$DB_PASS = '';

try {
    $pdo = new PDO(
        "mysql:host=$DB_HOST;dbname=$DB_NAME;charset=utf8mb4",
        $DB_USER, $DB_PASS,
        [ PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
          PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC ]
    );
} catch (Exception $e) {
    http_response_code(500);
    echo json_encode(['error' => 'DB connection failed: ' . $e->getMessage()]);
    exit;
}

// â”€â”€ Route parsing â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Works under any sub-path (Laragon, XAMPP, live server).
// We only care about the segments AFTER api.php.
// e.g. /webapp/php/api.php/apps/5  â†’  action=apps, param=5
$uri      = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
$selfName = basename(__FILE__); // 'api.php'
$afterSelf = '';
$pos = strpos($uri, $selfName);
if ($pos !== false) {
    $afterSelf = substr($uri, $pos + strlen($selfName));
}
$segments = array_values(array_filter(explode('/', trim($afterSelf, '/')), 'strlen'));
$action   = $segments[0] ?? '';
$param    = $segments[1] ?? '';
$method   = $_SERVER['REQUEST_METHOD'];
$body     = json_decode(file_get_contents('php://input'), true) ?? [];

// â”€â”€ Helper: attach download links to an app row â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function getLinks($pdo, $appId) {
    $s = $pdo->prepare("SELECT * FROM download_links WHERE application_id = ? ORDER BY sort");
    $s->execute([$appId]);
    return $s->fetchAll();
}

// â”€â”€ Helper: save download links (delete + re-insert) â”€â”€â”€â”€â”€â”€â”€â”€â”€
function saveLinks($pdo, $appId, $links) {
    $pdo->prepare("DELETE FROM download_links WHERE application_id = ?")->execute([$appId]);
    foreach (($links ?? []) as $i => $l) {
        if (empty($l['url'])) continue;
        $pdo->prepare("INSERT INTO download_links (application_id, label, url, type, sort)
                        VALUES (?, ?, ?, ?, ?)")
            ->execute([$appId, $l['label'] ?? "Mirror ".($i+1), $l['url'], $l['type'] ?? 'external', $i]);
    }
}

// â”€â”€ Helper: slugify â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function makeSlug($str) {
    $str = strtolower(trim($str));
    $str = preg_replace('/[^a-z0-9]+/', '-', $str);
    return trim($str, '-');
}

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
//  ROUTES
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

// â”€â”€ GET /api.php/ping â”€â”€ health check â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if ($method === 'GET' && $action === 'ping') {
    echo json_encode(['ok' => true, 'db' => $DB_NAME]);
    exit;
}

// â”€â”€ GET /api.php/categories â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if ($method === 'GET' && $action === 'categories') {
    $rows = $pdo->query("SELECT * FROM categories ORDER BY sort ASC")->fetchAll();
    echo json_encode($rows);
    exit;
}

// â”€â”€ GET /api.php/apps â”€â”€ all published apps â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if ($method === 'GET' && $action === 'apps' && $param === '') {
    $q        = $_GET['q']        ?? '';
    $category = $_GET['category'] ?? '';
    $limit    = min((int)($_GET['limit']  ?? 100), 200);
    $offset   = (int)($_GET['offset'] ?? 0);

    $where = ['a.published = 1'];
    $vals  = [];

    if ($category && $category !== 'all-apps') {
        $where[] = 'a.category = ?';
        $vals[]  = $category;
    }
    if ($q) {
        $where[] = '(a.name LIKE ? OR a.description LIKE ?)';
        $vals[]  = "%$q%";
        $vals[]  = "%$q%";
    }

    $whereSQL = implode(' AND ', $where);

    $countStmt = $pdo->prepare("SELECT COUNT(*) FROM applications a WHERE $whereSQL");
    $countStmt->execute($vals);
    $total = (int)$countStmt->fetchColumn();

    $stmt = $pdo->prepare("SELECT a.*, c.name as category_name FROM applications a
                            LEFT JOIN categories c ON c.slug = a.category
                            WHERE $whereSQL
                            ORDER BY a.downloads DESC
                            LIMIT $limit OFFSET $offset");
    $stmt->execute($vals);
    $rows = $stmt->fetchAll();

    foreach ($rows as &$r) {
        $r['download_links'] = getLinks($pdo, $r['id']);
        $r['featured']    = (bool)$r['featured'];
        $r['recommended'] = (bool)$r['recommended'];
        $r['published']   = (bool)$r['published'];
        $r['category']    = ['slug' => $r['category'], 'name' => $r['category_name'] ?? $r['category']];
        unset($r['category_name']);
    }
    echo json_encode(['rows' => $rows, 'count' => $total]);
    exit;
}

// â”€â”€ GET /api.php/apps/all â”€â”€ all apps including drafts (admin) â”€â”€
if ($method === 'GET' && $action === 'apps' && $param === 'all') {
    $stmt = $pdo->query("SELECT a.*, c.name as category_name FROM applications a
                          LEFT JOIN categories c ON c.slug = a.category
                          ORDER BY a.created_at DESC");
    $rows = $stmt->fetchAll();
    foreach ($rows as &$r) {
        $r['featured']    = (bool)$r['featured'];
        $r['recommended'] = (bool)$r['recommended'];
        $r['published']   = (bool)$r['published'];
        $r['categories']  = ['slug' => $r['category'], 'name' => $r['category_name'] ?? $r['category']];
        unset($r['category_name']);
    }
    echo json_encode($rows);
    exit;
}

// â”€â”€ GET /api.php/app/{slug} â”€â”€ single app by slug â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if ($method === 'GET' && $action === 'app' && $param) {
    $stmt = $pdo->prepare("SELECT a.*, c.name as category_name, c.slug as category_slug
                            FROM applications a
                            LEFT JOIN categories c ON c.slug = a.category
                            WHERE a.slug = ? AND a.published = 1");
    $stmt->execute([$param]);
    $app = $stmt->fetch();
    if (!$app) { http_response_code(404); echo json_encode(['error' => 'Not found']); exit; }
    $app['download_links'] = getLinks($pdo, $app['id']);
    $app['screenshots']    = [];
    $app['featured']       = (bool)$app['featured'];
    $app['recommended']    = (bool)$app['recommended'];
    $app['published']      = (bool)$app['published'];
    $app['requirements']   = json_decode($app['requirements'] ?? '{}', true) ?? [];
    $app['changelog']      = json_decode($app['changelog']    ?? '[]', true) ?? [];
    $app['category']       = ['slug' => $app['category_slug'], 'name' => $app['category_name']];
    unset($app['category_name'], $app['category_slug']);
    echo json_encode($app);
    exit;
}

// â”€â”€ GET /api.php/appbyid/{id} â”€â”€ single app by id â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if ($method === 'GET' && $action === 'appbyid' && $param) {
    $stmt = $pdo->prepare("SELECT * FROM applications WHERE id = ? AND published = 1");
    $stmt->execute([$param]);
    $app = $stmt->fetch();
    if (!$app) { http_response_code(404); echo json_encode(['error' => 'Not found']); exit; }
    $app['download_links'] = getLinks($pdo, $app['id']);
    $app['requirements']   = json_decode($app['requirements'] ?? '{}', true) ?? [];
    $app['changelog']      = json_decode($app['changelog']    ?? '[]', true) ?? [];
    $app['featured']       = (bool)$app['featured'];
    $app['recommended']    = (bool)$app['recommended'];
    $app['published']      = (bool)$app['published'];
    echo json_encode($app);
    exit;
}

// â”€â”€ POST /api.php/apps â”€â”€ create new app â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if ($method === 'POST' && $action === 'apps') {
    $slug = $body['slug'] ?? makeSlug($body['name'] ?? '');
    $stmt = $pdo->prepare("INSERT INTO applications
        (name, slug, description, long_description, category, ver, os,
         publisher, publisher_url, official_url, license, icon_url, size,
         featured, recommended, published, requirements, changelog)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    $stmt->execute([
        $body['name']             ?? '',
        $slug,
        $body['description']      ?? '',
        $body['long_description'] ?? '',
        $body['category']         ?? 'utilities',
        $body['ver']              ?? '',
        $body['os']               ?? 'Windows 10+',
        $body['publisher']        ?? '',
        $body['publisher_url']    ?? '',
        $body['official_url']     ?? '',
        $body['license']          ?? 'Free',
        $body['icon_url']         ?? null,
        $body['size']             ?? null,
        $body['featured']         ? 1 : 0,
        $body['recommended']      ? 1 : 0,
        $body['published']        ? 1 : 0,
        json_encode($body['requirements'] ?? []),
        json_encode($body['changelog']    ?? []),
    ]);
    $newId = (int)$pdo->lastInsertId();
    saveLinks($pdo, $newId, $body['download_links'] ?? []);
    echo json_encode(['id' => $newId, 'slug' => $slug]);
    exit;
}

// â”€â”€ PUT /api.php/apps/{id} â”€â”€ update app â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if ($method === 'PUT' && $action === 'apps' && $param) {
    $slug = $body['slug'] ?? makeSlug($body['name'] ?? '');
    $stmt = $pdo->prepare("UPDATE applications SET
        name=?, slug=?, description=?, long_description=?, category=?, ver=?, os=?,
        publisher=?, publisher_url=?, official_url=?, license=?, icon_url=?, size=?,
        featured=?, recommended=?, published=?, requirements=?, changelog=?, updated_at=NOW()
        WHERE id=?");
    $stmt->execute([
        $body['name']             ?? '',
        $slug,
        $body['description']      ?? '',
        $body['long_description'] ?? '',
        $body['category']         ?? 'utilities',
        $body['ver']              ?? '',
        $body['os']               ?? 'Windows 10+',
        $body['publisher']        ?? '',
        $body['publisher_url']    ?? '',
        $body['official_url']     ?? '',
        $body['license']          ?? 'Free',
        $body['icon_url']         ?? null,
        $body['size']             ?? null,
        $body['featured']         ? 1 : 0,
        $body['recommended']      ? 1 : 0,
        $body['published']        ? 1 : 0,
        json_encode($body['requirements'] ?? []),
        json_encode($body['changelog']    ?? []),
        $param
    ]);
    saveLinks($pdo, $param, $body['download_links'] ?? []);
    echo json_encode(['ok' => true]);
    exit;
}

// â”€â”€ PATCH /api.php/apps/{id} â”€â”€ partial update (toggle published/featured) â”€â”€
if ($method === 'PATCH' && $action === 'apps' && $param) {
    $allowed = ['published', 'featured', 'recommended'];
    $sets = []; $vals = [];
    foreach ($body as $k => $v) {
        if (in_array($k, $allowed)) { $sets[] = "$k = ?"; $vals[] = $v ? 1 : 0; }
    }
    if (!$sets) { echo json_encode(['ok' => true]); exit; }
    $vals[] = $param;
    $pdo->prepare("UPDATE applications SET " . implode(', ', $sets) . ", updated_at=NOW() WHERE id=?")->execute($vals);
    echo json_encode(['ok' => true]);
    exit;
}

// â”€â”€ DELETE /api.php/apps/{id} â”€â”€ delete app â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if ($method === 'DELETE' && $action === 'apps' && $param) {
    $pdo->prepare("DELETE FROM applications WHERE id = ?")->execute([$param]);
    echo json_encode(['ok' => true]);
    exit;
}

// â”€â”€ POST /api.php/clicks â”€â”€ record download click â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
if ($method === 'POST' && $action === 'clicks') {
    $appId  = (int)($body['application_id'] ?? 0);
    $linkId = $body['link_id'] ?? null;
    if ($appId) {
        $pdo->prepare("INSERT INTO download_clicks (application_id, link_id) VALUES (?,?)")->execute([$appId, $linkId]);
        $pdo->prepare("UPDATE applications SET downloads = downloads + 1 WHERE id = ?")->execute([$appId]);
    }
    echo json_encode(['ok' => true]);
    exit;
}

// â”€â”€ GET /api.php/download/{linkId} â”€â”€ proxy Mega file â”€â”€â”€â”€â”€â”€â”€â”€
// Fetches the Mega file server-side and streams it with
// Content-Disposition: attachment so Chrome shows it in the
// download bar immediately on click â€” no waiting in the page.
if ($method === 'GET' && $action === 'download' && $param) {
    $stmt = $pdo->prepare("SELECT * FROM download_links WHERE id = ?");
    $stmt->execute([$param]);
    $link = $stmt->fetch();
    if (!$link) { http_response_code(404); echo json_encode(['error' => 'Link not found']); exit; }

    if ($link['type'] !== 'mega') {
        header('Location: ' . $link['url'], true, 302);
        exit;
    }

    $megaUrl = $link['url'];
    preg_match('#mega\.nz/(?:file|#)/?([A-Za-z0-9_-]+)#([A-Za-z0-9_-]+)#', $megaUrl, $m);
    if (!$m) preg_match('#([A-Za-z0-9_-]{8,})#([A-Za-z0-9_-]{22,})#', $megaUrl, $m);
    if (!$m) { http_response_code(400); echo json_encode(['error' => 'Invalid Mega URL']); exit; }

    $fileId  = $m[1];
    $fileKey = $m[2];

    $apiReq = json_encode([['a' => 'g', 'g' => 1, 'p' => $fileId]]);
    $ch = curl_init('https://g.api.mega.co.nz/cs');
    curl_setopt_array($ch, [CURLOPT_POST => true, CURLOPT_POSTFIELDS => $apiReq, CURLOPT_RETURNTRANSFER => true, CURLOPT_HTTPHEADER => ['Content-Type: application/json'], CURLOPT_TIMEOUT => 15]);
    $resp = curl_exec($ch); curl_close($ch);
    $data = json_decode($resp, true);
    if (!$data || !isset($data[0]['g'])) { http_response_code(502); echo json_encode(['error' => 'Could not get download URL from Mega']); exit; }

    $dlUrl = $data[0]['g'];
    $at    = $data[0]['at'];
    $size  = $data[0]['s'];

    $keyBytes  = base64url_decode($fileKey);
    $aesKey    = [];
    for ($i = 0; $i < 16; $i++) $aesKey[] = ord($keyBytes[$i]) ^ ord($keyBytes[$i + 16]);
    $aesKeyStr = implode('', array_map('chr', $aesKey));

    $atDecoded = base64url_decode($at);
    $decrypted = openssl_decrypt($atDecoded, 'AES-128-CBC', $aesKeyStr, OPENSSL_RAW_DATA | OPENSSL_ZERO_PADDING, str_repeat("\0", 16));
    $filename  = 'download';
    if ($decrypted && strpos($decrypted, 'MEGA') === 0) {
        $atJson = json_decode(rtrim(substr($decrypted, 4), "\0"), true);
        if (isset($atJson['n'])) $filename = $atJson['n'];
    }

    header('Content-Type: application/octet-stream');
    header('Content-Disposition: attachment; filename="' . addslashes($filename) . '"');
    header('Content-Length: ' . $size);
    header('Cache-Control: no-store');
    header('Access-Control-Allow-Origin: *');
    if (ob_get_level()) ob_end_flush();
    flush();

    $nonce = substr($keyBytes, 16, 8);
    $pos   = 0;
    $buf   = '';
    $ch = curl_init($dlUrl);
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => false, CURLOPT_TIMEOUT => 0,
        CURLOPT_WRITEFUNCTION => function($curl, $chunk) use (&$buf, &$pos, $aesKeyStr, $nonce) {
            $buf .= $chunk;
            while (strlen($buf) >= 16) {
                $block    = substr($buf, 0, 16); $buf = substr($buf, 16);
                $counter  = $nonce . pack('J', intdiv($pos, 16));
                $keystream = openssl_encrypt($counter, 'AES-128-ECB', $aesKeyStr, OPENSSL_RAW_DATA | OPENSSL_ZERO_PADDING);
                echo $block ^ $keystream; $pos += 16;
            }
            flush(); return strlen($chunk);
        }
    ]);
    curl_exec($ch); curl_close($ch);
    if (strlen($buf) > 0) {
        $counter   = $nonce . pack('J', intdiv($pos, 16));
        $keystream = openssl_encrypt($counter, 'AES-128-ECB', $aesKeyStr, OPENSSL_RAW_DATA | OPENSSL_ZERO_PADDING);
        echo substr($buf ^ $keystream, 0, strlen($buf));
    }

    $appStmt = $pdo->prepare("SELECT application_id FROM download_links WHERE id = ?");
    $appStmt->execute([$param]);
    $appRow = $appStmt->fetch();
    if ($appRow) {
        $pdo->prepare("INSERT INTO download_clicks (application_id, link_id) VALUES (?,?)")->execute([$appRow['application_id'], $param]);
        $pdo->prepare("UPDATE applications SET downloads = downloads + 1 WHERE id = ?")->execute([$appRow['application_id']]);
    }
    exit;
}

function base64url_decode($str) {
    return base64_decode(strtr($str, '-_', '+/') . str_repeat('=', (4 - strlen($str) % 4) % 4));
}


if ($method === 'GET' && $action === 'stats') {
    $totalApps   = (int)$pdo->query("SELECT COUNT(*) FROM applications")->fetchColumn();
    $totalClicks = (int)$pdo->query("SELECT COUNT(*) FROM download_clicks")->fetchColumn();
    $top         = $pdo->query("SELECT name, downloads FROM applications ORDER BY downloads DESC LIMIT 6")->fetchAll();
    echo json_encode(['totalApps' => $totalApps, 'totalClicks' => $totalClicks, 'topDownloads' => $top, 'dailyClicks' => [], 'storageFiles' => 0]);
    exit;
}

// â”€â”€ 404 fallback â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
http_response_code(404);
echo json_encode(['error' => "Unknown route: $method /api.php/$action/$param"]);

