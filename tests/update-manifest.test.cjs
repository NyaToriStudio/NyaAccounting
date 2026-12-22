const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const manifest = require('../.test-build-tests/services/updateManifest.js');

function makeRelease({
  tag,
  name = `NyaAccounting ${tag}`,
  prerelease = false,
  draft = false,
  withApk = true,
  publishedAt = '2026-12-20T00:00:00Z',
}) {
  const version = tag.startsWith('v') ? tag.slice(1) : tag;
  return {
    tag_name: tag,
    name,
    draft,
    prerelease,
    html_url: `https://github.com/NyaToriStudio/NyaAccounting/releases/tag/${tag}`,
    published_at: publishedAt,
    body: `Release notes for ${tag}`,
    assets: withApk
      ? [
          {
            name: `NyaAccounting-${version}-android.apk`,
            browser_download_url: `https://github.com/NyaToriStudio/NyaAccounting/releases/download/${tag}/NyaAccounting-${version}-android.apk`,
            size: 123456,
          },
          {
            name: `NyaAccounting-${version}-android.apk.sha256`,
            browser_download_url: `https://github.com/NyaToriStudio/NyaAccounting/releases/download/${tag}/NyaAccounting-${version}-android.apk.sha256`,
            size: 96,
          },
        ]
      : [],
  };
}

test('resolves smart default update channel from installed version and explicit preference', () => {
  assert.equal(manifest.defaultUpdateChannelForVersion('2.0.0-beta.3'), 'beta');
  assert.equal(manifest.defaultUpdateChannelForVersion('v2.0.0-rc.1'), 'beta');
  assert.equal(manifest.defaultUpdateChannelForVersion('1.0.15'), 'stable');
  assert.equal(manifest.defaultUpdateChannelForVersion('2.0.0'), 'stable');

  assert.equal(manifest.resolveUpdateChannel(undefined, '2.0.0-beta.3'), 'beta');
  assert.equal(manifest.resolveUpdateChannel(null, '1.0.15'), 'stable');
  assert.equal(manifest.resolveUpdateChannel('stable', '2.0.0-beta.3'), 'stable');
  assert.equal(manifest.resolveUpdateChannel('beta', '1.0.15'), 'beta');
  assert.equal(manifest.updateChannelLabel('stable'), '稳定版');
  assert.equal(manifest.updateChannelLabel('beta'), 'Beta 版');
});

test('compares stable and full SemVer prerelease versions accurately', () => {
  assert.equal(manifest.compareVersions('1.10.0', '1.2.0'), 1);
  assert.equal(manifest.compareVersions('v1.2.0', '1.2.0'), 0);
  assert.equal(manifest.compareVersions('1.2.0', '1.2.1'), -1);

  // Full SemVer prerelease ordering:
  // 2.0.0-beta.1 < 2.0.0-beta.2 < 2.0.0-beta.10 < 2.0.0 < 2.1.0-beta.1
  const ordered = [
    '1.0.15',
    '2.0.0-alpha',
    '2.0.0-alpha.1',
    '2.0.0-alpha.beta',
    '2.0.0-beta',
    '2.0.0-beta.1',
    '2.0.0-beta.2',
    '2.0.0-beta.10',
    '2.0.0-rc.1',
    '2.0.0',
    '2.1.0-beta.1',
  ];
  for (let i = 0; i < ordered.length; i += 1) {
    assert.equal(manifest.compareVersions(ordered[i], ordered[i]), 0);
    for (let j = i + 1; j < ordered.length; j += 1) {
      assert.equal(
        manifest.compareVersions(ordered[i], ordered[j]),
        -1,
        `expected ${ordered[i]} < ${ordered[j]}`,
      );
      assert.equal(
        manifest.compareVersions(ordered[j], ordered[i]),
        1,
        `expected ${ordered[j]} > ${ordered[i]}`,
      );
    }
  }

  // Switching from beta 2.0.0-beta.3 back to stable 1.0.15 must NOT offer a downgrade.
  assert.equal(manifest.compareVersions('1.0.15', '2.0.0-beta.3'), -1);

  // Build metadata does not affect precedence.
  assert.equal(manifest.compareVersions('2.0.0-beta.3+build.1', '2.0.0-beta.3+build.2'), 0);
  assert.throws(() => manifest.compareVersions('2.0.0-beta.01', '2.0.0'), /SemVer/);
});

test('parses a GitHub release and selects its APK asset', () => {
  const release = manifest.parseGitHubRelease({
    tag_name: 'v1.2.0',
    name: 'NyaAccounting 1.2.0',
    draft: false,
    prerelease: false,
    html_url: 'https://github.com/NyaToriStudio/NyaAccounting/releases/tag/v1.2.0',
    published_at: '2026-08-04T00:00:00Z',
    body: '修复更新流程。',
    assets: [
      {
        name: 'SHA256SUMS',
        browser_download_url: 'https://github.com/example/checksums',
        size: 80,
      },
      {
        name: 'NyaAccounting-1.2.0-android.apk',
        browser_download_url: 'https://github.com/example/app.apk',
        size: 1234,
      },
    ],
  });

  assert.equal(release.version, '1.2.0');
  assert.equal(release.prerelease, false);
  assert.equal(release.apkAsset.name, 'NyaAccounting-1.2.0-android.apk');
  assert.equal(release.apkAsset.sizeBytes, 1234);
});

test('parses beta releases on beta channel and rejects drafts or prereleases on stable channel', () => {
  const betaPayload = makeRelease({ tag: 'v2.0.0-beta.4', prerelease: true });
  assert.throws(
    () => manifest.parseGitHubRelease(betaPayload),
    /不是稳定版本/,
  );
  assert.throws(
    () => manifest.parseGitHubRelease(makeRelease({ tag: 'v1.2.0', prerelease: true })),
    /不是稳定版本/,
  );
  assert.throws(
    () => manifest.parseGitHubRelease(makeRelease({ tag: 'v2.0.0-beta.4', draft: true }), { channel: 'beta' }),
    /草稿/,
  );

  const parsedBeta = manifest.parseGitHubRelease(betaPayload, { channel: 'beta' });
  assert.equal(parsedBeta.version, '2.0.0-beta.4');
  assert.equal(parsedBeta.prerelease, true);
  assert.equal(parsedBeta.apkAsset.name, 'NyaAccounting-2.0.0-beta.4-android.apk');

  assert.equal(manifest.isValidGitHubRepository('NyaToriStudio/NyaAccounting'), true);
  assert.equal(manifest.isValidGitHubRepository('not-a-repository'), false);
});

test('selectGitHubRelease chooses highest valid SemVer release per channel', () => {
  const mixedReleases = [
    makeRelease({ tag: 'v2.1.0-beta.1', draft: true, prerelease: true }),
    makeRelease({ tag: 'v2.0.0-beta.2', prerelease: true }),
    makeRelease({ tag: 'v2.0.0-beta.10', prerelease: true }),
    makeRelease({ tag: 'v2.0.0-beta.3', prerelease: true }),
    makeRelease({ tag: 'v1.0.15', prerelease: false }),
    makeRelease({ tag: 'v1.0.14', prerelease: false }),
    makeRelease({ tag: 'v2.0.0-alpha.99', prerelease: false }), // misflagged prerelease tag
    { tag_name: 'nightly', draft: false, prerelease: false, html_url: 'https://example.com', assets: [] },
  ];

  const stableSelected = manifest.selectGitHubRelease(mixedReleases, 'stable');
  assert.equal(stableSelected.version, '1.0.15');
  assert.equal(stableSelected.prerelease, false);
  assert.equal(manifest.isReleaseNewer(stableSelected, '2.0.0-beta.3'), false);
  assert.equal(manifest.isReleaseNewer(stableSelected, '1.0.14'), true);

  const betaSelected = manifest.selectGitHubRelease(mixedReleases, 'beta');
  assert.equal(betaSelected.version, '2.0.0-beta.10');
  assert.equal(betaSelected.prerelease, true);
  assert.equal(manifest.isReleaseNewer(betaSelected, '2.0.0-beta.3'), true);

  // Once 2.0.0 stable ships, beta channel should pick 2.0.0 over 2.0.0-beta.10.
  const withStable200 = [
    ...mixedReleases,
    makeRelease({ tag: 'v2.0.0', prerelease: false }),
  ];
  assert.equal(manifest.selectGitHubRelease(withStable200, 'beta').version, '2.0.0');
  assert.equal(manifest.selectGitHubRelease(withStable200, 'stable').version, '2.0.0');
  assert.equal(
    manifest.isReleaseNewer(manifest.selectGitHubRelease(withStable200, 'beta'), '2.0.0-beta.10'),
    true,
  );

  // After 2.1.0-beta.1 ships, beta picks 2.1.0-beta.1 while stable stays on 2.0.0.
  const withNextBeta = [
    ...withStable200,
    makeRelease({ tag: 'v2.1.0-beta.1', prerelease: true }),
  ];
  assert.equal(manifest.selectGitHubRelease(withNextBeta, 'beta').version, '2.1.0-beta.1');
  assert.equal(manifest.selectGitHubRelease(withNextBeta, 'stable').version, '2.0.0');
});

test('selectGitHubRelease prefers releases with a valid APK and falls back when none have APKs', () => {
  const releases = [
    makeRelease({ tag: 'v2.0.0-beta.4', prerelease: true, withApk: true }),
    makeRelease({ tag: 'v2.0.0-beta.5', prerelease: true, withApk: false }),
  ];
  const selected = manifest.selectGitHubRelease(releases, 'beta');
  assert.equal(selected.version, '2.0.0-beta.4');
  assert.ok(selected.apkAsset);

  const noApkReleases = [
    makeRelease({ tag: 'v2.0.0-beta.2', prerelease: true, withApk: false }),
    makeRelease({ tag: 'v2.0.0-beta.10', prerelease: true, withApk: false }),
  ];
  const fallback = manifest.selectGitHubRelease(noApkReleases, 'beta');
  assert.equal(fallback.version, '2.0.0-beta.10');
  assert.equal(fallback.apkAsset, null);
});

test('keeps Android APK installation permission in the built app inputs', () => {
  const appConfig = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'app.json'), 'utf8'),
  );
  const androidManifest = fs.readFileSync(
    path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
    'utf8',
  );

  assert.ok(appConfig.expo.android.permissions.includes('REQUEST_INSTALL_PACKAGES'));
  assert.match(
    androidManifest,
    /android\.permission\.REQUEST_INSTALL_PACKAGES/,
  );
});
