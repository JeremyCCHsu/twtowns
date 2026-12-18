// 匯出 / 匯入。檔案以名稱而非代碼為鍵，方便直接用文字編輯器修改：
//
//   鄉鎮市區:
//     臺北市:
//       信義區: red
//   縣市:
//     澎湖縣: blue

import { dump, load } from '../vendor/js-yaml/js-yaml.esm.min.mjs';
import { normalize } from './regions.js';
import { COLORS, HEX } from './store.js';

const TOWNS = '鄉鎮市區';
const COUNTIES = '縣市';

const HEADER = `# 臺灣 368 足跡地圖
# 顏色可用：${COLORS.map((c) => `${c.id}（${c.name}）`).join('、')}
# 可以直接編輯；也接受簡寫，例如「臺北市: [信義區, 大安區]」
`;

export function toYaml(store, regions, date) {
  const towns = {};
  const counties = {};
  for (const county of regions.counties) {
    const own = store.color(county.code);
    if (own) counties[county.name] = own;
    for (const town of county.towns) {
      const color = store.color(town.code);
      if (color) (towns[county.name] ??= {})[town.name] = color;
    }
  }
  const document = { 版本: 1, 匯出日期: date };
  if (Object.keys(towns).length) document[TOWNS] = towns;
  if (Object.keys(counties).length) document[COUNTIES] = counties;
  return HEADER + dump(document, { lineWidth: -1 });
}

const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 把「清單」或「名稱: 顏色」統一成 [名稱, 顏色] 陣列。 */
function pairs(value) {
  if (Array.isArray(value)) return value.map((name) => [String(name), undefined]);
  if (isMapping(value)) return Object.entries(value);
  return null;
}

/**
 * 解析匯入的文字（YAML，或身為其子集的 JSON）。
 * 認不得的項目不會中斷匯入，而是列在 problems 讓使用者知道。
 */
export function fromYaml(text, regions, defaultColor) {
  let document;
  try {
    document = load(text);
  } catch (error) {
    const line = error.mark ? `（第 ${error.mark.line + 1} 行）` : '';
    throw new Error(`檔案格式有誤${line}，請確認是有效的 YAML。`);
  }
  if (!isMapping(document) || !(TOWNS in document || COUNTIES in document)) {
    throw new Error(`檔案中找不到「${TOWNS}」或「${COUNTIES}」，不是足跡地圖的匯出檔。`);
  }

  const entries = [];
  const problems = [];
  const countyByName = new Map(regions.counties.map((c) => [normalize(c.name), c]));

  const add = (region, color, label) => {
    if (color !== undefined && color !== null && !HEX[color]) {
      problems.push(`${label}：沒有「${color}」這個顏色，改用預設色`);
    }
    entries.push([region.code, HEX[color] ? color : defaultColor]);
  };

  for (const [countyName, value] of pairs(document[COUNTIES] ?? {}) ?? []) {
    const county = countyByName.get(normalize(countyName));
    if (county) add(county, value, countyName);
    else problems.push(`找不到縣市「${countyName}」`);
  }

  for (const [countyName, value] of pairs(document[TOWNS] ?? {}) ?? []) {
    const county = countyByName.get(normalize(countyName));
    if (!county) {
      problems.push(`找不到縣市「${countyName}」`);
      continue;
    }
    const list = pairs(value);
    if (!list) {
      problems.push(`「${countyName}」底下沒有鄉鎮市區`);
      continue;
    }
    for (const [townName, color] of list) {
      const town = county.towns.find((t) => normalize(t.name) === normalize(townName));
      if (town) add(town, color, countyName + townName);
      else problems.push(`${countyName}沒有「${townName}」`);
    }
  }
  return { entries, problems };
}
