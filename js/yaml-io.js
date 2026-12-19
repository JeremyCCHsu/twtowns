// 匯出 / 匯入。檔案以名稱而非代碼為鍵，方便直接用文字編輯器修改：
//
//   村里:
//     臺北市:
//       信義區:
//         西村里: red
//   鄉鎮市區:
//     臺北市:
//       信義區: red
//   縣市:
//     澎湖縣: blue
//   地標:
//     - { 名稱: 奇美博物館, 緯度: 22.9344, 經度: 120.2264 }

import { dump, load } from '../vendor/js-yaml/js-yaml.esm.min.mjs';
import { normalize } from './regions.js';
import { COLORS, parseColor } from './store.js';

const VILLAGES = '村里';
const TOWNS = '鄉鎮市區';
const COUNTIES = '縣市';
const PINS = '地標';

const HEADER = `# 臺灣 368 足跡地圖
# 顏色可用：${COLORS.map((c) => `${c.id}（${c.name}）`).join('、')}
# 自訂顏色用色碼，記得加引號，例如 '#e0719b'（沒有引號的 # 在 YAML 裡是註解）
# 「鄉鎮市區」代表整區塗滿；只走過部分村里的列在「村里」
# 可以直接編輯；也接受簡寫，例如「臺北市: [信義區, 大安區]」
`;

/** 匯出時若有村里紀錄，需要先載入村里界才知道名稱。 */
export async function toYaml(store, regions, date) {
  if (store.hasVillages) await regions.loadVillages();

  const villages = {};
  const towns = {};
  const counties = {};
  for (const county of regions.counties) {
    const own = store.recorded(county.code);
    if (own) counties[county.name] = own;
    for (const town of county.children) {
      const color = store.recorded(town.code);
      if (color) (towns[county.name] ??= {})[town.name] = color;
      for (const village of town.children) {
        const villageColor = store.recorded(village.code);
        if (villageColor) {
          ((villages[county.name] ??= {})[town.name] ??= {})[village.name] = villageColor;
        }
      }
    }
  }
  const document = { 版本: 1, 匯出日期: date };
  for (const [key, section] of [[VILLAGES, villages], [TOWNS, towns], [COUNTIES, counties]]) {
    if (Object.keys(section).length) document[key] = section;
  }
  if (store.pins.length) {
    document[PINS] = store.pins.map(({ name, lng, lat }) => ({ 名稱: name, 緯度: lat, 經度: lng }));
  }
  return HEADER + dump(document, { lineWidth: -1 });
}

const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 把「清單」或「名稱: 顏色」統一成 [名稱, 顏色] 陣列。 */
function pairs(value) {
  if (Array.isArray(value)) return value.map((name) => [String(name), undefined]);
  if (isMapping(value)) return Object.entries(value);
  return [];
}

/**
 * 解析匯入的文字（YAML，或身為其子集的 JSON）。
 * 認不得的項目不會中斷匯入，而是列在 problems 讓使用者知道。
 */
export async function fromYaml(text, regions, defaultColor) {
  let document;
  try {
    document = load(text);
  } catch (error) {
    const line = error.mark ? `（第 ${error.mark.line + 1} 行）` : '';
    throw new Error(`檔案格式有誤${line}，請確認是有效的 YAML。`);
  }
  const sections = [VILLAGES, TOWNS, COUNTIES, PINS];
  if (!isMapping(document) || !sections.some((key) => key in document)) {
    throw new Error(`檔案中找不到「${sections.join('」「')}」任何一項，不是足跡地圖的匯出檔。`);
  }
  if (document[VILLAGES]) {
    await regions.loadVillages().catch(() => {
      throw new Error('檔案含有村里紀錄，但村里界載入失敗，請檢查網路後再試一次。');
    });
  }

  const entries = [];
  const problems = [];

  /** 沿著「縣市 → 鄉鎮市區 → 村里」往下走，到達 depth 指定的層級時記錄顏色。 */
  function read(section, candidates, depth, path) {
    for (const [name, value] of pairs(section)) {
      const region = candidates.find((r) => normalize(r.name) === normalize(name));
      if (!region) {
        problems.push(path ? `${path}沒有「${name}」` : `找不到縣市「${name}」`);
      } else if (depth > 0) {
        if (!pairs(value).length) problems.push(`「${path}${name}」底下沒有內容`);
        read(value, region.children, depth - 1, path + name);
      } else {
        const color = parseColor(value);
        if (value !== undefined && value !== null && !color) {
          problems.push(`${path}${name}：沒有「${value}」這個顏色，改用預設色`);
        }
        entries.push([region.code, color ?? defaultColor]);
      }
    }
  }
  read(document[COUNTIES], regions.counties, 0, '');
  read(document[TOWNS], regions.counties, 1, '');
  read(document[VILLAGES], regions.counties, 2, '');

  const pins = [];
  for (const item of Array.isArray(document[PINS]) ? document[PINS] : []) {
    const pin = { name: item?.名稱, lng: Number(item?.經度), lat: Number(item?.緯度) };
    const valid = item?.經度 != null && item?.緯度 != null && Math.abs(pin.lat) <= 90;
    if (valid && Number.isFinite(pin.lng) && Number.isFinite(pin.lat)) pins.push(pin);
    else problems.push(`地標「${item?.名稱 ?? '未命名'}」沒有正確的緯度與經度`);
  }
  return { entries, pins, problems };
}
