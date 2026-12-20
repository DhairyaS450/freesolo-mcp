/**
 * Node-only parts of core: reading the Flash CLI login and local files for upload.
 * The hosted server never imports this module, so it has no code that can read a file.
 */

export { flashConfigPath, type KeyLookup, readFlashCliKey, resolveApiKey } from './flash-config.js';
export {
  createUploadsPort,
  KEY_SCAN_BYTES,
  UPLOAD_FILE_TIMEOUT_MS,
  type UploadsPortOptions,
} from './upload-port.js';
export {
  blockedNameReason,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_FILES,
  uploadFingerprint,
  type ValidatedUpload,
  type ValidateUploadsOptions,
  validateUploads,
} from './uploads.js';
