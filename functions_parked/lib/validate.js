// Upload validation: allowed installer types, filename sanitization,
// size limits, checksum format. Focused on software distribution files.

import { ApiError } from './http.js';

export const ALLOWED_TYPES = {
  exe: 'application/vnd.microsoft.portable-executable',
  msi: 'application/x-msi',
  zip: 'application/zip',
  '7z': 'application/x-7z-compressed',
};

const EXT_DISPLAY = Object.keys(ALLOWED_TYPES).join(', ');

/** Returns { name, ext, mime, asciiName }. Throws ApiError on invalid input. */
export function validateUploadName(rawName) {
  if (typeof rawName !== 'string' || rawName.length === 0) throw new ApiError(400, 'invalid_filename', 'filename is required.');
  // strip directory components and control characters
  let name = rawName.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (name.startsWith('.')) throw new ApiError(400, 'invalid_filename', 'File names must not start with a dot.');
  if (name.length > 180) throw new ApiError(400, 'invalid_filename', 'File name too long (max 180 chars).');
  const dot = name.lastIndexOf('.');
  if (dot < 1) throw new ApiError(400, 'invalid_ext', `File must have an extension. Allowed: ${EXT_DISPLAY}.`);
  const ext = name.slice(dot + 1).toLowerCase();
  if (!ALLOWED_TYPES[ext]) throw new ApiError(400, 'invalid_ext', `Type ".${ext}" is not allowed. Allowed: ${EXT_DISPLAY}.`);
  const mime = ALLOWED_TYPES[ext];
  return { name, ext, mime, asciiName: toAsciiFallback(name) };
}

/** Deterministic ASCII fallback for Content-Disposition headers. */
export function toAsciiFallback(name) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  const asciiBase = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_').replace(/\s+/g, ' ').trim();
  return `${asciiBase || 'file'}.${ext}`;
}

export function contentDisposition(filename, asciiName) {
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function validateSize(sizeBytes, cfg) {
  const n = Number(sizeBytes);
  if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, 'invalid_size', 'size must be a positive integer.');
  const max = cfg.MAX_FILE_GB * 1024 ** 3;
  if (n > max) throw new ApiError(400, 'file_too_large', `Maximum file size is ${cfg.MAX_FILE_GB} GB.`);
  return n;
}

export function validateSha256(hash) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
    throw new ApiError(400, 'invalid_checksum', 'sha256 must be the 64-character lowercase hex digest of the file.');
  }
  return hash;
}

export const STORAGE_TARGETS = ['cloudflare_r2', 'google_drive', 'both'];

export function validateStorageTarget(target) {
  if (!STORAGE_TARGETS.includes(target)) {
    throw new ApiError(400, 'invalid_target', `storage_target must be one of: ${STORAGE_TARGETS.join(', ')}.`);
  }
  return target;
}
