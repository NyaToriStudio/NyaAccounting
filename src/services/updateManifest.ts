import type { UpdateChannel } from '../domain/types';

export type { UpdateChannel } from '../domain/types';

export type GitHubReleaseAsset = {
  name: string;
  browserDownloadUrl: string;
  sizeBytes: number | null;
};

export type GitHubReleaseInfo = {
  tagName: string;
  version: string;
  name: string;
  htmlUrl: string;
  publishedAt: string | null;
  body: string;
  prerelease: boolean;
  apkAsset: GitHubReleaseAsset | null;
};

export type ParsedVersion = {
  major: number;
  minor: number;
  patch: number;
  prerelease: ReadonlyArray<string | number>;
};

export type ParseGitHubReleaseOptions = {
  channel?: UpdateChannel;
};

const semverPattern =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const numericIdentifierPattern = /^(0|[1-9]\d*)$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseSemVer(value: string): ParsedVersion | null {
  const match = semverPattern.exec(value.trim());
  if (!match) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split('.').map((part) =>
        numericIdentifierPattern.test(part) ? Number(part) : part,
      )
    : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

export function parseVersion(
  value: string,
  options: { allowPrerelease?: boolean } = {},
): ParsedVersion | null {
  const parsed = parseSemVer(value);
  if (!parsed) {
    return null;
  }
  if (!options.allowPrerelease && parsed.prerelease.length > 0) {
    return null;
  }
  return parsed;
}

export function isPrereleaseVersion(value: string): boolean {
  const parsed = parseSemVer(value);
  return Boolean(parsed && parsed.prerelease.length > 0);
}

export function defaultUpdateChannelForVersion(version: string): UpdateChannel {
  return isPrereleaseVersion(version) ? 'beta' : 'stable';
}

export function resolveUpdateChannel(
  preferredChannel: UpdateChannel | null | undefined,
  currentVersion: string,
): UpdateChannel {
  if (preferredChannel === 'stable' || preferredChannel === 'beta') {
    return preferredChannel;
  }
  return defaultUpdateChannelForVersion(currentVersion);
}

export function updateChannelLabel(channel: UpdateChannel): string {
  return channel === 'beta' ? 'Beta 版' : '稳定版';
}

export function compareVersions(left: string, right: string): number {
  const leftVersion = parseSemVer(left);
  const rightVersion = parseSemVer(right);
  if (!leftVersion || !rightVersion) {
    throw new Error('只能比较有效的 SemVer 版本。');
  }
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (leftVersion[key] !== rightVersion[key]) {
      return leftVersion[key] > rightVersion[key] ? 1 : -1;
    }
  }

  const leftPre = leftVersion.prerelease;
  const rightPre = rightVersion.prerelease;
  if (leftPre.length === 0 && rightPre.length === 0) {
    return 0;
  }
  if (leftPre.length === 0) {
    return 1;
  }
  if (rightPre.length === 0) {
    return -1;
  }

  const sharedLength = Math.min(leftPre.length, rightPre.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const a = leftPre[index];
    const b = rightPre[index];
    if (a === b) {
      continue;
    }
    if (typeof a === 'number' && typeof b === 'number') {
      return a > b ? 1 : -1;
    }
    if (typeof a === 'number') {
      return -1;
    }
    if (typeof b === 'number') {
      return 1;
    }
    return a > b ? 1 : -1;
  }

  if (leftPre.length !== rightPre.length) {
    return leftPre.length > rightPre.length ? 1 : -1;
  }
  return 0;
}

export function isReleaseNewer(
  release: GitHubReleaseInfo | null,
  currentVersion: string,
): boolean {
  if (!release) {
    return false;
  }
  try {
    return compareVersions(release.version, currentVersion) > 0;
  } catch {
    return false;
  }
}

export function isValidGitHubRepository(value: string): boolean {
  return repositoryPattern.test(value.trim());
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`GitHub Release 缺少有效的 ${field}。`);
  }
  return value.trim();
}

export function parseGitHubRelease(
  value: unknown,
  options: ParseGitHubReleaseOptions = {},
): GitHubReleaseInfo {
  if (!isRecord(value)) {
    throw new Error('GitHub Release 响应格式无效。');
  }

  if (value.draft === true) {
    throw new Error('GitHub Release 仍为草稿版本。');
  }

  const channel = options.channel ?? 'stable';
  const tagName = requiredString(value.tag_name, 'tag_name');
  const version = tagName.startsWith('v') ? tagName.slice(1) : tagName;
  const parsed = parseSemVer(version);
  if (!parsed) {
    throw new Error(
      channel === 'stable'
        ? `GitHub Release 标签 ${tagName} 不是稳定版本。`
        : `GitHub Release 标签 ${tagName} 不是有效的语义化版本。`,
    );
  }

  const prerelease = value.prerelease === true || parsed.prerelease.length > 0;
  if (channel === 'stable' && prerelease) {
    throw new Error(`GitHub Release 标签 ${tagName} 不是稳定版本。`);
  }

  const assets = Array.isArray(value.assets) ? value.assets : [];
  const apk = assets
    .filter(isRecord)
    .map((asset) => {
      const name = typeof asset.name === 'string' ? asset.name.trim() : '';
      const browserDownloadUrl =
        typeof asset.browser_download_url === 'string'
          ? asset.browser_download_url.trim()
          : '';
      const sizeBytes =
        typeof asset.size === 'number' && Number.isSafeInteger(asset.size)
          ? asset.size
          : null;
      return { name, browserDownloadUrl, sizeBytes } satisfies GitHubReleaseAsset;
    })
    .find(
      (asset) =>
        asset.name.toLowerCase().endsWith('.apk') &&
        /^https:\/\//i.test(asset.browserDownloadUrl),
    );

  return {
    tagName,
    version,
    name:
      typeof value.name === 'string' && value.name.trim()
        ? value.name.trim()
        : tagName,
    htmlUrl: requiredString(value.html_url, 'html_url'),
    publishedAt:
      typeof value.published_at === 'string' ? value.published_at : null,
    body: typeof value.body === 'string' ? value.body.trim() : '',
    prerelease,
    apkAsset: apk ?? null,
  };
}

export function selectGitHubRelease(
  releases: unknown,
  channel: UpdateChannel = 'stable',
): GitHubReleaseInfo | null {
  if (!Array.isArray(releases)) {
    throw new Error('GitHub Release 列表响应格式无效。');
  }

  const candidates: GitHubReleaseInfo[] = [];
  for (const item of releases) {
    try {
      candidates.push(parseGitHubRelease(item, { channel }));
    } catch {
      // Skip drafts, malformed tags, or prereleases on the stable channel.
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  const withApk = candidates.filter((release) => release.apkAsset !== null);
  const pool = withApk.length > 0 ? withApk : candidates;

  return pool.reduce<GitHubReleaseInfo>((best, candidate) => {
    const cmp = compareVersions(candidate.version, best.version);
    if (cmp > 0) {
      return candidate;
    }
    if (cmp === 0 && candidate.apkAsset && !best.apkAsset) {
      return candidate;
    }
    return best;
  }, pool[0]);
}
