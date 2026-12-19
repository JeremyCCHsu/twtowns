// 地點搜尋：內建資料、OpenStreetMap 線上搜尋，以及解析從 Google 地圖貼上的座標或網址。

import { normalize } from './regions.js';

/** 可以放地標的範圍，涵蓋本島、離島與南海諸島。 */
const inRange = (lng, lat) => lng > 114 && lng < 124.6 && lat > 10 && lat < 27;

let loading;
/** 第一次使用搜尋時才載入；失敗後可以重試。 */
export function loadPlaces(regions) {
  loading ??= fetch('data/places.json')
    .then((response) => {
      if (!response.ok) throw new Error(`places.json：HTTP ${response.status}`);
      return response.json();
    })
    .then(({ kinds, places }) =>
      places.map(([name, kind, lng, lat, code]) => {
        const town = regions.byCode.get(code);
        const area = `${town.parent.name}${town.name}`;
        const key = normalize(name);
        return { name, kind: kinds[kind], lng, lat, area, key, full: normalize(area) + key };
      }),
    )
    .catch((error) => {
      loading = undefined;
      throw error;
    });
  return loading;
}

/** 依序包含每個字，例如「饒河街夜市」可以找到「饒河街觀光夜市」。 */
function containsInOrder(text, query) {
  let at = 0;
  for (const char of query) {
    at = text.indexOf(char, at) + 1;
    if (!at) return false;
  }
  return true;
}

/** 空白分隔的詞都要符合，可以加上縣市或區名縮小範圍，例如「鼎泰豐 信義」。 */
export function searchPlaces(places, query, limit = 12) {
  const words = query.trim().split(/\s+/).map(normalize).filter(Boolean);
  if (!words.length || words[0].length < 2) return [];
  const [main] = words;
  const scored = [];
  for (const place of places) {
    if (!words.slice(1).every((word) => place.full.includes(word))) continue;
    let score;
    if (place.key === main) score = 0;
    else if (place.key.startsWith(main)) score = 1;
    else if (place.key.includes(main)) score = 2;
    else if (main.length >= 3 && containsInOrder(place.key, main)) score = 3;
    else if (main.length >= 4 && containsInOrder(place.full, main)) score = 4;
    else continue;
    scored.push({ place, score: score + place.key.length / 100 });
  }
  return scored.sort((a, b) => a.score - b.score).slice(0, limit).map((s) => s.place);
}

/** 線上搜尋 OpenStreetMap（Photon 服務）。只在使用者主動點選時呼叫。 */
export async function searchOnline(query, regions) {
  const url = new URL('https://photon.komoot.io/api/');
  url.search = new URLSearchParams({ q: query, limit: 15, lang: 'default', bbox: '114,10,124.6,27' });
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Photon：HTTP ${response.status}`);
  const { features } = await response.json();
  const seen = new Set();
  return features
    .filter(({ properties: p }) => p.name && p.countrycode === 'TW')
    .map(({ properties: p, geometry: { coordinates: [lng, lat] } }) => {
      const town = regions.townAt(lng, lat);
      const area = town ? `${town.parent.name}${town.name}` : '';
      return { name: p.name, lng, lat, area: [area, p.street].filter(Boolean).join(' ') };
    })
    .filter(({ name, lng, lat }) => {
      const key = `${name}${lng.toFixed(3)}${lat.toFixed(3)}`;
      return !seen.has(key) && seen.add(key);
    });
}

const toPoint = (first, second) => {
  let [lat, lng] = [Number(first), Number(second)];
  if (lat > 90) [lat, lng] = [lng, lat]; // 有人習慣先寫經度
  const round = (value) => Math.round(value * 1e6) / 1e6; // 約 10 公分
  return inRange(lng, lat) ? { lng: round(lng), lat: round(lat) } : null;
};

const DMS = /(\d+)°\s*(\d+)['′]\s*([\d.]+)["″]\s*([NSEW])/gi;

/**
 * 解析貼上的座標或 Google 地圖網址，回傳：
 *   { lng, lat, name? } 可以放地標的位置
 *   { error }           看得出是位置，但無法使用
 *   null                一般的搜尋文字
 */
export function parseLocation(text) {
  const input = text.trim();
  const outside = { error: '這個位置不在臺灣範圍內' };

  if (/^https?:\/\//i.test(input)) {
    if (/goo\.gl|g\.co\//i.test(input)) {
      return { error: '短網址無法直接讀取，請改貼座標' };
    }
    if (!/google\.[a-z.]+\/maps|maps\.google\./i.test(input)) return null;
    const pair =
      input.match(/!3d(-?[\d.]+)!4d(-?[\d.]+)/) ??
      input.match(/[?&](?:q|query|ll|destination)=(-?[\d.]+)(?:,|%2C)\+?(-?[\d.]+)/i) ??
      input.match(/@(-?[\d.]+),(-?[\d.]+)/);
    if (!pair) return { error: '這個網址裡沒有座標，請改貼座標' };
    const point = toPoint(pair[1], pair[2]);
    if (!point) return outside;
    const name = input.match(/\/place\/([^/@?]+)/)?.[1];
    try {
      const decoded = decodeURIComponent((name ?? '').replaceAll('+', ' '));
      // 沒有名稱的地點，網址裡放的是座標本身
      if (decoded && !/^[\d.,°'"NSEW\s-]+$/i.test(decoded)) point.name = decoded;
    } catch { /* 名稱編碼不完整時只用座標 */ }
    return point;
  }

  const degrees = [...input.matchAll(DMS)];
  if (degrees.length === 2) {
    const value = ([, d, m, s]) => Number(d) + m / 60 + s / 3600;
    return toPoint(value(degrees[0]), value(degrees[1])) ?? outside;
  }
  const pair = input.match(/^[(（]?\s*(\d{1,3}\.\d+)\s*[,，\s]\s*(\d{1,3}\.\d+)\s*[)）]?$/);
  return pair ? (toPoint(pair[1], pair[2]) ?? outside) : null;
}
