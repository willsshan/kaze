import { describe, expect, it } from 'vitest';
import { compareVersions, pickAsset, pickUpdate, releaseHighlights, type GhRelease } from '../src/main/update-logic.ts';

const asset = (name: string, size = 100, digest?: string) => ({ name, browser_download_url: `https://example.com/${name}`, size, digest });
const release = (tag: string, extra: Partial<GhRelease> = {}): GhRelease => ({
  tag_name: tag, name: `Kaze ${tag}`, body: '## 这个版本的新东西\n\n- 新功能\n\n## 下载\n\n表格', html_url: `https://github.com/x/releases/tag/${tag}`,
  draft: false, prerelease: true, published_at: '2026-10-19T00:00:00Z',
  assets: [asset(`Kaze-${tag.slice(1)}-arm64.dmg`, 200, `sha256:${'a'.repeat(64)}`), asset(`Kaze-Setup-${tag.slice(1)}-x64.exe`, 100), asset(`Kaze-Setup-${tag.slice(1)}-x64.exe.blockmap`)],
  ...extra,
});

describe('检查更新', () => {
  it('比较版本号', () => {
    expect(compareVersions('0.0.10', '0.0.9')).toBeGreaterThan(0);
    expect(compareVersions('v1.2.0', '1.2.0')).toBe(0);
    expect(compareVersions('1.0.0', '1.0.0-beta.2')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta.10', '1.0.0-beta.2')).toBeGreaterThan(0);
    expect(compareVersions('0.1.0', '0.0.99')).toBeGreaterThan(0);
  });

  it('按平台挑安装包', () => {
    const r = release('v0.0.3');
    expect(pickAsset(r.assets, 'win32', 'x64')?.name).toBe('Kaze-Setup-0.0.3-x64.exe');
    expect(pickAsset(r.assets, 'darwin', 'arm64')?.name).toBe('Kaze-0.0.3-arm64.dmg');
    expect(pickAsset(r.assets, 'darwin', 'x64')).toBeNull();
    expect(pickAsset(r.assets, 'linux', 'x64')).toBeNull();
  });

  it('挑最新的、跳过草稿和旧版本，带上校验值', () => {
    const list = [release('v0.0.2'), release('v0.0.4', { draft: true }), release('v0.0.3'), release('v0.0.1')];
    const u = pickUpdate(list, '0.0.2', 'darwin', 'arm64')!;
    expect(u.version).toBe('0.0.3');
    expect(u.asset).toMatchObject({ name: 'Kaze-0.0.3-arm64.dmg', size: 200, sha256: 'a'.repeat(64) });
    expect(pickUpdate(list, '0.0.3', 'darwin', 'arm64')).toBeNull();
    expect(pickUpdate(list, '0.0.2', 'win32', 'x64')!.asset).toMatchObject({ name: 'Kaze-Setup-0.0.3-x64.exe', sha256: null });
  });

  it('更新说明只留「这个版本的新东西」', () => {
    expect(releaseHighlights(release('v0.0.3').body!)).toBe('- 新功能');
    expect(releaseHighlights('只有一段话')).toBe('只有一段话');
  });
});
