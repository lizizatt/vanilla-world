// Local WoW Forever CASC overlay source (side project).
// Wraps an AssetSource so Riverglades tiles on Eastern Kingdoms (tx=[37..43], ty=[44..49]) and
// wowf\m2\, wowf\wmo\, wowf\tex\, and Zephras Isle assets load from /wowf/ (served by server.mjs).

const RIVERGLADES_TX = [37, 43];
const RIVERGLADES_TY = [44, 49];
const AZEROTH_ADT = /^world\\maps\\azeroth\\azeroth_(\d+)_(\d+)\.adt$/i;
const ZEPHRAS_ADT = /^world\\maps\\zephras\\zephras_(\d+)_(\d+)\.adt$/i;
const WOWF_ASSET = /^wowf\\(m2|wmo|tex)\\([a-z0-9_]+\.(?:m2|wmo|blp))$/i;

export function wowfUrlForPath(path, baseUrl = '/wowf') {
  const norm = String(path).replaceAll('/', '\\');
  const mAsset = norm.match(WOWF_ASSET);
  if (mAsset) return `${baseUrl}/${mAsset[1].toLowerCase()}/${mAsset[2].toLowerCase()}`;

  const mAz = norm.match(AZEROTH_ADT);
  if (mAz) {
    const tx = Number(mAz[1]), ty = Number(mAz[2]);
    if (tx >= RIVERGLADES_TX[0] && tx <= RIVERGLADES_TX[1] && ty >= RIVERGLADES_TY[0] && ty <= RIVERGLADES_TY[1]) {
      return `${baseUrl}/riverglades/riverglades_${tx}_${ty}.adt`;
    }
  }

  const mZeph = norm.match(ZEPHRAS_ADT);
  if (mZeph) {
    const tx = Number(mZeph[1]), ty = Number(mZeph[2]);
    return `${baseUrl}/zephras/zephras_${tx}_${ty}.adt`;
  }
  return null;
}

export function withWowfOverlay(base, { baseUrl = '/wowf', fetcher = globalThis.fetch } = {}) {
  if (!base) throw new Error('withWowfOverlay requires a base source');
  return {
    get fingerprint() { return `${base.fingerprint}+wowf1`; },
    get archives() { return base.archives; },
    get stats() { return base.stats; },
    async read(path, opts) {
      const url = wowfUrlForPath(path, baseUrl);
      if (url && fetcher) {
        const res = await fetcher(url);
        if (res.ok) return new Uint8Array(await res.arrayBuffer());
      }
      return base.read(path, opts);
    },
  };
}
