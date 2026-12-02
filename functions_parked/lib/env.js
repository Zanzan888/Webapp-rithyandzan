// Configuration loading + validation. Secrets come only from environment
// (Cloudflare Pages secrets in production, .dev.vars locally).

const REQUIRED = [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SESSION_SECRET',
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
];

const OPTIONAL_NUMBERS = {
  MAX_FILE_GB: 20,
  MULTIPART_THRESHOLD_MB: 256,
  PART_SIZE_MB: 128,
  MAX_PROXY_UPLOAD_MB: 90, // browser → function → Drive (Drive-only target)
  UPLOAD_URL_TTL: 3600,    // lifetime of presigned upload URLs (seconds)
  DOWNLOAD_URL_TTL: 300,   // lifetime of presigned download URLs (seconds)
  DL_RATE_PER_MIN: 40,
  AUTH_RATE_PER_MIN: 8,
};

export function getConfig(env) {
  const missing = REQUIRED.filter((k) => !env[k]);
  if (missing.length > 0) {
    const err = new Error(`Missing required environment variables: ${missing.join(', ')}`);
    err.code = 'config_missing';
    throw err;
  }
  const cfg = {
    SUPABASE_URL: String(env.SUPABASE_URL).replace(/\/+$/, ''),
    SUPABASE_SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY,
    SESSION_SECRET: env.SESSION_SECRET,
    ADMIN_PASSWORD_HASH: env.ADMIN_PASSWORD_HASH,
    ADMIN_TOTP_SECRET: env.ADMIN_TOTP_SECRET || '',

    R2_ACCOUNT_ID: env.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
    R2_BUCKET: env.R2_BUCKET,
    R2_CUSTOM_DOMAIN: (env.R2_CUSTOM_DOMAIN || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, ''),
    DOWNLOAD_MODE: env.DOWNLOAD_MODE === 'domain' && env.R2_CUSTOM_DOMAIN ? 'domain' : 'signed',

    DRIVE_CLIENT_ID: env.DRIVE_CLIENT_ID || '',
    DRIVE_CLIENT_SECRET: env.DRIVE_CLIENT_SECRET || '',
    DRIVE_ROOT_FOLDER_ID: env.DRIVE_ROOT_FOLDER_ID || '',
    ENCRYPTION_KEY: env.ENCRYPTION_KEY || '',

    VT_API_KEY: env.VT_API_KEY || '',
    BRAND_NAME: env.BRAND_NAME || 'ZanSoft',
  };
  for (const [k, def] of Object.entries(OPTIONAL_NUMBERS)) {
    const raw = Number(env[k]);
    cfg[k] = Number.isFinite(raw) && raw > 0 ? raw : def;
  }
  cfg.driveConfigured = Boolean(cfg.DRIVE_CLIENT_ID && cfg.DRIVE_CLIENT_SECRET);
  cfg.canUseDrive = cfg.driveConfigured && Boolean(cfg.ENCRYPTION_KEY);
  return cfg;
}

export function requireDrive(cfg) {
  if (!cfg.driveConfigured) {
    const err = new Error('Google Drive is not configured (DRIVE_CLIENT_ID / DRIVE_CLIENT_SECRET missing).');
    err.code = 'drive_not_configured';
    throw err;
  }
  if (!cfg.ENCRYPTION_KEY) {
    const err = new Error('ENCRYPTION_KEY is required to store Drive tokens securely.');
    err.code = 'config_missing';
    throw err;
  }
}
