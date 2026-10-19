// 检查更新的纯逻辑（不依赖 Electron，方便测试）：比版本号、从 GitHub Releases 里挑出这台电脑该用的新版本。

/** GitHub Releases 接口返回的一项（只取用得到的字段） */
export type GhRelease = {
  tag_name: string;
  name: string | null;
  body: string | null;
  html_url: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  assets: { name: string; browser_download_url: string; size: number; digest?: string | null }[];
};

export type UpdateInfo = {
  version: string;
  name: string;
  /** 更新说明（Markdown） */
  notes: string;
  /** Release 页面 */
  url: string;
  publishedAt: string | null;
  /** 这台电脑该下载的安装包；没有对应平台的包时为 null，只能去页面上看 */
  asset: { name: string; url: string; size: number; sha256: string | null } | null;
};

/** 1.2.3、v1.2.3、1.2.3-beta.1 → 可比较的数组；比较规则同 semver：正式版比同号的预发布版新 */
function parse(v: string): { nums: number[]; pre: string | null } {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(v.trim());
  if (!m) return { nums: [0, 0, 0], pre: null };
  return { nums: [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)], pre: m[4] ?? null };
}

export function compareVersions(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  const pa = x.pre.split('.');
  const pb = y.pre.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = Number(pa[i]);
    const nb = Number(pb[i]);
    if (!Number.isNaN(na) && !Number.isNaN(nb)) { if (na !== nb) return na - nb; }
    else if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** 这台电脑用哪个安装包：Windows 用 Kaze-Setup-…-x64.exe，macOS 用对应芯片的 .dmg */
export function pickAsset(assets: GhRelease['assets'], platform: string, arch: string): GhRelease['assets'][number] | null {
  const want =
    platform === 'win32' ? new RegExp(`^Kaze-Setup-.*-${arch === 'arm64' ? 'arm64' : 'x64'}\\.exe$`, 'i') :
    platform === 'darwin' ? new RegExp(`-${arch === 'arm64' ? 'arm64' : 'x64'}\\.dmg$`, 'i') :
    null;
  return want ? assets.find((a) => want.test(a.name)) ?? null : null;
}

/**
 * 从最近的几个 Release 里挑出比当前版本新、而且最新的一个。
 * 草稿不算；预发布版也算（现在发的都是预发布版），除非当前用的是正式版而有更新的正式版。
 */
export function pickUpdate(releases: GhRelease[], current: string, platform: string, arch: string): UpdateInfo | null {
  const candidates = releases
    .filter((r) => !r.draft && compareVersions(r.tag_name, current) > 0)
    .sort((a, b) => compareVersions(b.tag_name, a.tag_name));
  const r = candidates[0];
  if (!r) return null;
  const asset = pickAsset(r.assets, platform, arch);
  const digest = asset?.digest && /^sha256:([0-9a-f]{64})$/i.exec(asset.digest);
  return {
    version: r.tag_name.replace(/^v/, ''),
    name: r.name || r.tag_name,
    notes: (r.body ?? '').trim(),
    url: r.html_url,
    publishedAt: r.published_at,
    asset: asset ? { name: asset.name, url: asset.browser_download_url, size: asset.size, sha256: digest ? digest[1].toLowerCase() : null } : null,
  };
}

/** 更新说明里只留「这个版本的新东西」，下载和安装说明在应用里用不上 */
export function releaseHighlights(notes: string): string {
  const parts = notes.split(/^(?=## )/m);
  const news = parts.find((p) => /^## (这个版本|更新内容|What'?s new)/i.test(p));
  return (news ?? parts[0] ?? '').replace(/^## .*\n+/, '').trim();
}
