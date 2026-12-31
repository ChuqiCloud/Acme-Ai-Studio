/**
 * P4-05 client version helpers and server-advertised update policy.
 *
 * The instance publishes its own version and an optional per-channel policy on GET /health/live
 * (`clientPolicy.desktop` / `clientPolicy.mobile`). A client below `minVersion` must upgrade
 * before continuing; one below `latestVersion` gets a dismissible notice. Package authenticity is
 * a separate concern: desktop installers are verified against a minisign manifest in the Rust
 * bridge, and Android APKs are signed in CI with a fixed GitHub Secrets keystore.
 */
export const WEB_APP_VERSION = '0.2.4';

export interface ClientChannelPolicy {
  minVersion?: string;
  latestVersion?: string;
  downloadUrl?: string;
}

export interface ClientPolicy {
  desktop?: ClientChannelPolicy;
  mobile?: ClientChannelPolicy;
}

export interface HealthLive {
  status: string;
  version?: string;
  clientPolicy?: ClientPolicy;
}

export type UpdateState = 'ok' | 'optional' | 'required';

export interface UpdateAssessment {
  state: UpdateState;
  currentVersion: string;
  minVersion: string | null;
  latestVersion: string | null;
  downloadUrl: string | null;
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseNumber(part: string): number | null {
  if (!/^\d+$/.test(part)) return null;
  if (part.length > 1 && part.startsWith('0')) return null;
  const value = Number(part);
  return Number.isSafeInteger(value) ? value : null;
}

function validIdentifiers(raw: string): boolean {
  if (raw.length === 0) return false;
  return raw.split('.').every((id) => id.length > 0 && /^[0-9A-Za-z-]+$/.test(id));
}

function parseVersion(raw: string): ParsedVersion | null {
  if (raw.length === 0 || raw.length > 64 || /\s/.test(raw)) return null;
  const plusParts = raw.split('+');
  if (plusParts.length > 2) return null;
  const withoutBuild = plusParts[0] ?? '';
  const build = plusParts[1];
  if (build !== undefined && !validIdentifiers(build)) return null;
  const dash = withoutBuild.indexOf('-');
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  const pre = dash === -1 ? null : withoutBuild.slice(dash + 1);
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const major = parseNumber(parts[0] ?? '');
  const minor = parseNumber(parts[1] ?? '');
  const patch = parseNumber(parts[2] ?? '');
  if (major === null || minor === null || patch === null) return null;
  let prerelease: string[] = [];
  if (pre !== null) {
    if (!validIdentifiers(pre)) return null;
    prerelease = pre.split('.');
    for (const id of prerelease) {
      if (/^\d+$/.test(id) && parseNumber(id) === null) return null;
    }
  }
  return { major, minor, patch, prerelease };
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const a = left[index] ?? '';
    const b = right[index] ?? '';
    const aNum = /^\d+$/.test(a) ? Number(a) : null;
    const bNum = /^\d+$/.test(b) ? Number(b) : null;
    let diff = 0;
    if (aNum !== null && bNum !== null) diff = aNum === bNum ? 0 : aNum < bNum ? -1 : 1;
    else if (aNum !== null) diff = -1;
    else if (bNum !== null) diff = 1;
    else diff = a === b ? 0 : a < b ? -1 : 1;
    if (diff !== 0) return diff;
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

/** Semantic-version comparison; build metadata is ignored and prereleases sort before releases. */
export function compareVersions(left: string, right: string): -1 | 0 | 1 | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  const pre = comparePrerelease(a.prerelease, b.prerelease);
  return pre === 0 ? 0 : pre < 0 ? -1 : 1;
}

export function isValidVersion(value: unknown): value is string {
  return typeof value === 'string' && parseVersion(value) !== null;
}

function parseChannelPolicy(raw: unknown): ClientChannelPolicy | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const policy: ClientChannelPolicy = {};
  if (isValidVersion(source.minVersion)) policy.minVersion = source.minVersion;
  if (isValidVersion(source.latestVersion)) policy.latestVersion = source.latestVersion;
  if (typeof source.downloadUrl === 'string') {
    const url = source.downloadUrl.trim();
    if (/^https?:\/\//i.test(url) && !/[\s\u0000-\u001f]/.test(url)) policy.downloadUrl = url;
  }
  return Object.keys(policy).length === 0 ? null : policy;
}

export function parseClientPolicy(raw: unknown): ClientPolicy | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const desktop = parseChannelPolicy(source.desktop);
  const mobile = parseChannelPolicy(source.mobile);
  const policy: ClientPolicy = {};
  if (desktop !== null) policy.desktop = desktop;
  if (mobile !== null) policy.mobile = mobile;
  return Object.keys(policy).length === 0 ? null : policy;
}

/** Validates a GET /health/live payload; malformed responses yield null instead of throwing. */
export function parseHealthLive(raw: unknown): HealthLive | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  if (source.status !== 'ok') return null;
  const health: HealthLive = { status: 'ok' };
  if (isValidVersion(source.version)) health.version = source.version;
  const policy = parseClientPolicy(source.clientPolicy);
  if (policy !== null) health.clientPolicy = policy;
  return health;
}

/** Decides whether the running client is current, should be offered an update, or must upgrade. */
export function evaluateUpdatePolicy(currentVersion: string, policy: ClientChannelPolicy | null | undefined): UpdateAssessment {
  const base: UpdateAssessment = {
    state: 'ok',
    currentVersion,
    minVersion: null,
    latestVersion: null,
    downloadUrl: null,
  };
  if (policy === null || policy === undefined) return base;
  const minVersion = isValidVersion(policy.minVersion) ? policy.minVersion : null;
  const latestVersion = isValidVersion(policy.latestVersion) ? policy.latestVersion : null;
  const downloadUrl = typeof policy.downloadUrl === 'string' && /^https?:\/\//i.test(policy.downloadUrl) ? policy.downloadUrl : null;
  const assessment: UpdateAssessment = { state: 'ok', currentVersion, minVersion, latestVersion, downloadUrl };
  if (!isValidVersion(currentVersion)) return assessment;
  if (minVersion !== null && compareVersions(currentVersion, minVersion) === -1) {
    return { ...assessment, state: 'required' };
  }
  if (latestVersion !== null && compareVersions(currentVersion, latestVersion) === -1) {
    return { ...assessment, state: 'optional' };
  }
  return assessment;
}
