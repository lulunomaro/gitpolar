/**
 * Shared HTML/attribute escaping, safe HTTP URL filtering, and deterministic avatar markup.
 * Pure ES Module with zero external dependencies and strict CSP compliance (zero inline style attributes).
 */

const HTML_ENTITIES = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
});

const HTML_ESCAPE_RE = /[&<>"']/g;
const AVATAR_PALETTE = Object.freeze(['#a05bc7', '#218b7c', '#d08940', '#587bd1', '#ce6b85']);
const DEFAULT_AVATAR_NAME = 'polar-lab';

/**
 * Escape arbitrary values for safe HTML text and attribute interpolation.
 * Null and undefined normalize to empty string rather than "null"/"undefined".
 */
export function esc(value) {
  return String(value ?? '').replace(HTML_ESCAPE_RE, (ch) => HTML_ENTITIES[ch]);
}

export const escAttr = esc;

/**
 * Validate and normalize an HTTP(S) or safe relative URL.
 * Rejects javascript:, data:, file:, protocol-relative //, and control characters.
 */
export function safeHttpUrl(raw, { allowRelative = true } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) return '';
  if (allowRelative && (text.startsWith('/') || text.startsWith('#')) && !text.startsWith('//') && !text.startsWith('/\\')) {
    return text;
  }
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '';
  } catch {
    return '';
  }
}

function normalizeAvatarName(name) {
  return String(name ?? '').trim() || DEFAULT_AVATAR_NAME;
}

function hasCustomAvatar(avatars, safeName) {
  return Boolean(
    avatars &&
    typeof avatars === 'object' &&
    Object.hasOwn(avatars, safeName) &&
    avatars[safeName] !== null &&
    avatars[safeName] !== undefined &&
    String(avatars[safeName]) !== '',
  );
}

/**
 * Compute a stable cache key for avatar DOM diffing.
 */
export function avatarKey(name, avatars) {
  const safeName = normalizeAvatarName(name);
  return hasCustomAvatar(avatars, safeName)
    ? `${safeName}:v:${String(avatars[safeName])}`
    : `${safeName}:svg`;
}

/**
 * Render either a custom profile avatar image or a deterministic 5x5 symmetric SVG identicon.
 * Uses only SVG presentation attributes (zero inline style attributes).
 */
export function avatarMarkup(name, avatars, className = 'avatar') {
  const safeName = normalizeAvatarName(name);
  const safeClass = escAttr(String(className ?? '').trim() || 'avatar');
  if (hasCustomAvatar(avatars, safeName)) {
    const version = String(avatars[safeName]);
    return `<span class="${safeClass}"><img alt="" src="/api/profiles/${encodeURIComponent(safeName)}/avatar?v=${encodeURIComponent(version)}"></span>`;
  }
  let hash = 0;
  for (const char of safeName) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  const color = AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
  let cells = '';
  for (let y = 0; y < 5; y += 1) {
    for (let x = 0; x < 3; x += 1) {
      if ((hash >>> ((y * 3 + x) % 25)) & 1) {
        cells += `<rect x="${x * 6 + 5}" y="${y * 6 + 5}" width="6" height="6"/>`;
        if (x < 2) {
          cells += `<rect x="${(4 - x) * 6 + 5}" y="${y * 6 + 5}" width="6" height="6"/>`;
        }
      }
    }
  }
  return `<span class="${safeClass}" aria-hidden="true"><svg viewBox="0 0 40 40"><rect width="40" height="40" fill="#f0edf3"/><g fill="${color}">${cells}</g></svg></span>`;
}
