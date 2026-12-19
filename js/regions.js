// 行政區資料：載入界線、建立查詢表、搜尋。

/** 比對前統一寫法：「台」與「臺」混用很常見，罕用字則允許以常用字代替。 */
export const normalize = (text) =>
  String(text).toLowerCase().replace(/\s+/g, '')
    .replaceAll('台', '臺').replaceAll('𥕢', '曹').replaceAll('𦰡', '那');

async function loadJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}：HTTP ${response.status}`);
  return response.json();
}

/** 村里代碼是 11 碼，前 8 碼就是所屬鄉鎮市區的代碼。 */
const VILLAGE_CODE = /^\d{11}$/;
export const isVillageCode = (code) => VILLAGE_CODE.test(code);
export const townCodeOf = (villageCode) => villageCode.slice(0, 8);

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

/**
 * 地區物件：{ code, level, name, label, bounds, parent, children, childCount }
 * level 為 county / town / village；鄉鎮市區的 children 在村里界載入後才有內容，
 * 但 childCount 一開始就正確。
 */
export async function loadRegions() {
  const topology = await loadJson('data/boundaries.json');
  const geojson = {
    town: topojson.feature(topology, topology.objects.towns),
    county: topojson.feature(topology, topology.objects.counties),
    village: null,
  };

  /** 代碼 → 地區；縣市 5 碼、鄉鎮市區 8 碼、村里 11 碼，不會重複。 */
  const byCode = new Map();
  const index = [];

  function register(level, { properties: p, geometry }, parent, childCount = 0) {
    const region = {
      code: p.code, level, name: p.name, label: p.label,
      bounds: nearbyBounds(geometry, p.label), parent, children: [], childCount,
    };
    parent?.children.push(region);
    byCode.set(p.code, region);
    let path = '';
    for (let r = region; r; r = r.parent) path = r.name + path;
    index.push({
      region,
      name: normalize(p.name),
      path: normalize(path),
      near: normalize((parent?.name ?? '') + p.name),
      // 村里要輸入到比上一級更完整才比對路徑，否則搜尋「信義區」會跑出整區的里
      pathFrom: level === 'village' ? path.length - p.name.length + 1 : 0,
      nearFrom: level === 'village' ? parent.name.length + 1 : 0,
      en: p.en ? normalize(p.en) : null,
    });
    return region;
  }

  const counties = geojson.county.features.map((f) => register('county', f));
  const towns = geojson.town.features.map((f) =>
    register('town', f, byCode.get(f.properties.county), f.properties.villages));
  for (const county of counties) county.childCount = county.children.length;

  let villagesPromise;
  /** 村里界檔案較大，第一次需要時才載入；失敗後可以重試。 */
  function loadVillages() {
    villagesPromise ??= loadJson('data/villages.json').then(
      (data) => {
        geojson.village = topojson.feature(data, data.objects.villages);
        for (const feature of geojson.village.features) {
          register('village', feature, byCode.get(townCodeOf(feature.properties.code)));
        }
      },
      (error) => {
        villagesPromise = undefined;
        throw error;
      },
    );
    return villagesPromise;
  }

  const LEVEL_ORDER = { county: 0, town: 0.4, village: 0.8 };

  function search(query, { villages = true, limit = 30 } = {}) {
    const q = normalize(query);
    if (!q) return [];
    const scored = [];
    for (const { region, name, path, near, pathFrom, nearFrom, en } of index) {
      if (!villages && region.level === 'village') continue;
      let score;
      if (name === q) score = 0;
      else if (name.startsWith(q)) score = 1;
      else if (q.length >= pathFrom && path.startsWith(q)) score = 2;
      else if (q.length >= nearFrom && near.startsWith(q)) score = 2;
      else if (name.includes(q)) score = 3;
      else if (en?.startsWith(q)) score = 4;
      else continue;
      scored.push({ region, score: score + LEVEL_ORDER[region.level] });
    }
    return scored.sort((a, b) => a.score - b.score).slice(0, limit).map((s) => s.region);
  }

  /** 座標所在的鄉鎮市區；在海上則為 undefined。 */
  function townAt(lng, lat) {
    const inside = (ring) => {
      let odd = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) odd = !odd;
      }
      return odd;
    };
    const found = geojson.town.features.find(({ geometry: g }) =>
      (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).some(
        ([outer, ...holes]) => inside(outer) && !holes.some(inside),
      ));
    return found && byCode.get(found.properties.code);
  }

  return {
    geojson,
    byCode,
    townAt,
    counties,
    towns,
    villageTotal: towns.reduce((sum, town) => sum + town.childCount, 0),
    loadVillages,
    search,
  };
}
