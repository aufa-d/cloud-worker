/**
 * GGXView Worker configuration, path allowlists, TTL constants, and shared codecs.
 */

export const ALLOWED_UNITY_RE = /^unity_data\/[A-Za-z0-9._ ()+-]{1,200}\/[0-9a-fA-F]{32}\/__data$/;
export const ALLOWED_CATALOG_RE = /^local_data\/com\.unity\.addressables\/[A-Za-z0-9._/-]{1,200}\.bin$/i;
export const ALLOWED_HTTP_CACHE_RE =
  /^local_data\/com\.Tivadar\.Best\.HTTP\.v3\/LocalCache\/Content\/(?!.*(?:headers\.cache|\.headers|\.meta|\.tmp)$)[A-Za-z0-9._/-]{1,200}$/i;
export const ALLOWED_DIRECT_RE =
  /^local_data\/DirectCache\/(?!.*\.etag\.txt$)[A-Za-z0-9._/-]{1,240}\.(mp4|webm|dds|bmp|tga|tif|tiff|png|jpg|jpeg|webp|ogg|wav|m4a|mp3|json|txt)$/i;

export const RESERVED_STAGING_PATHS_RE =
  /(?:^|\/)baseline_catalog\.bin$|^local_data\/com\.Tivadar\.Best\.HTTP\.v3\/LocalCache\/Content\/0{32}(?:\/|$)/i;

export const HONEYPOT_PATHS = new Set([
  "/api/export/all",
  "/api/dump",
  "/api/media/dump",
  "/blobs/manifest.json",
  "/releases/latest/reg_all.json",
]);

export const CANARY_KEY_RE = /(?:^|\/)__canary_[A-Za-z0-9_-]+/i;

export const SESSION_TTL_SEC = 1800; // 30 minutes
export const TIER3_BLOCK_MS = 24 * 3600 * 1000; // 24h block (honeypot/canary hits only)
export const TIER2_RETENTION_MS = 7 * 24 * 3600 * 1000; // 7d flagged retention
export const MAX_ISOLATE_CACHE_ENTRIES = 2000;
export const RELEASE_CACHE_TTL_MS = 60 * 1000; // 60s cache for latest_release.json
export const SHARD_CACHE_TTL_MS = 15 * 60 * 1000; // 15m cache for immutable release shards
export const MAX_SHARD_CACHE_ENTRIES = 220;
export const LOCALE_LATEST_TTL_MS = 60 * 1000;
export const LOCALE_IDX_TTL_MS = 15 * 60 * 1000;

export const SHARD_COUNTS = { img: 16, spine: 16, audio: 128 };
export const AUDIO_SHARD_PREFIXES = [
  "Local/SoundEffects/",
  "ASASE/",
  "ASCM/",
  "ASBM/",
  "ASCS/",
  "ASCB/",
  "ASTM/",
  "ASA/",
  "ASS/",
  "SE/",
];

export const GITHUB_SYNC_STATE_KEY = "state/github_scenes_sync.json";
export const GITHUB_SCENES_PARSER_VERSION = 11;
export const GITHUB_SYNC_LOCK_TTL_MS = 15 * 60 * 1000;
export const GITHUB_REF_CACHE_TTL_MS = 45 * 1000;
export const DEFAULT_SCENES_REPO_URL = "https://github.com/takoyune/GardenSandbox-Scenes";
export const DEFAULT_SCENES_REPO_BRANCH = "main";
export const DEFAULT_SCENES_REPO_DIR = "scenes";
export const DEFAULT_SCENES_JP_REPO_DIR = "scenes-jp";

export const enc = new TextEncoder();
export const dec = new TextDecoder();
