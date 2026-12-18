// 行政區資料：載入界線、建立查詢表、搜尋。

/** 「台」與「臺」混用很常見，比對前一律統一。 */
export const normalize = (text) =>
  String(text).trim().toLowerCase().replaceAll('台', '臺').replace(/\s+/g, '');

async function loadJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}：HTTP ${response.status}`);
  return response.json();
}

/**
 * 用於縮放到該地區的範圍。旗津區含太平島、頭城鎮含釣魚臺，
 * 所以只取標籤所在地附近的陸塊，以免鏡頭拉到整個南海。
 */
function nearbyBounds(geometry, [x, y]) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const box = [x, y, x, y];
  for (const [ring] of polygons) {
    if (Math.abs(ring[0][0] - x) > 0.7 || Math.abs(ring[0][1] - y) > 0.7) continue;
    for (const [lng, lat] of ring) {
      box[0] = Math.min(box[0], lng);
      box[1] = Math.min(box[1], lat);
      box[2] = Math.max(box[2], lng);
      box[3] = Math.max(box[3], lat);
    }
  }
  return box;
}

export async function loadRegions() {
  const topology = await loadJson('data/boundaries.json');
  const geojson = {
    town: topojson.feature(topology, topology.objects.towns),
    county: topojson.feature(topology, topology.objects.counties),
  };

  /** 代碼 → 地區；縣市代碼 5 碼、鄉鎮市區 8 碼，不會重複。 */
  const byCode = new Map();
  for (const { properties: p, geometry } of geojson.county.features) {
    byCode.set(p.code, {
      code: p.code, level: 'county', name: p.name, en: p.en, label: p.label,
      bounds: nearbyBounds(geometry, p.label), towns: [],
    });
  }
  for (const { properties: p, geometry } of geojson.town.features) {
    const county = byCode.get(p.county);
    const town = {
      code: p.code, level: 'town', name: p.name, en: p.en, label: p.label,
      bounds: nearbyBounds(geometry, p.label), county,
    };
    county.towns.push(town);
    byCode.set(p.code, town);
  }

  const all = [...byCode.values()];
  const index = all.map((region) => ({
    region,
    name: normalize(region.name),
    full: normalize((region.county?.name ?? '') + region.name),
    en: normalize(region.en),
  }));

  function search(query, limit = 30) {
    const q = normalize(query);
    if (!q) return [];
    const scored = [];
    for (const { region, name, full, en } of index) {
      let score;
      if (name === q) score = 0;
      else if (name.startsWith(q)) score = 1;
      else if (full.startsWith(q)) score = 2;
      else if (name.includes(q) || full.includes(q)) score = 3;
      else if (en.startsWith(q)) score = 4;
      else continue;
      scored.push({ region, score: score + (region.level === 'county' ? 0 : 0.5) });
    }
    return scored.sort((a, b) => a.score - b.score).slice(0, limit).map((s) => s.region);
  }

  return {
    geojson,
    byCode,
    counties: all.filter((r) => r.level === 'county'),
    towns: all.filter((r) => r.level === 'town'),
    search,
  };
}
