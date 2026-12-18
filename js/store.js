// 足跡紀錄：哪些地區塗了什麼顏色。自動存到 localStorage，支援復原。

import { isVillageCode, townCodeOf } from './regions.js';

export const COLORS = [
  { id: 'red', name: '磚紅', hex: '#d9513c' },
  { id: 'amber', name: '琥珀', hex: '#efa92f' },
  { id: 'green', name: '茶綠', hex: '#5c9c58' },
  { id: 'blue', name: '海藍', hex: '#2f82ba' },
  { id: 'purple', name: '藤紫', hex: '#8a6cb9' },
  { id: 'pink', name: '莓粉', hex: '#e0719b' },
];
export const HEX = Object.fromEntries(COLORS.map((c) => [c.id, c.hex]));

const KEY = 'tw368.visited';
const HISTORY_LIMIT = 100;

export function createStore(regions) {
  /** 地區代碼 → 顏色 id。縣市、鄉鎮市區、村里共用一張表。 */
  let visited = new Map();
  /** 鄉鎮市區代碼 → 該區已塗色村里的顏色清單。由 visited 推得。 */
  let villageColors = new Map();
  let villageCount = 0;
  const history = [];
  const listeners = new Set();

  // 村里界可能還沒載入，所以村里只檢查代碼格式與所屬鄉鎮市區
  const known = (code) =>
    regions.byCode.has(code) || (isVillageCode(code) && regions.byCode.has(townCodeOf(code)));
  const accept = (entries) =>
    new Map(entries.filter(([code, color]) => known(code) && HEX[color]));

  function setVisited(next) {
    visited = next;
    villageColors = new Map();
    villageCount = 0;
    for (const [code, color] of visited) {
      if (!isVillageCode(code)) continue;
      villageCount += 1;
      const town = townCodeOf(code);
      if (villageColors.has(town)) villageColors.get(town).push(color);
      else villageColors.set(town, [color]);
    }
  }

  try {
    setVisited(accept(Object.entries(JSON.parse(localStorage.getItem(KEY) ?? '{}'))));
  } catch (error) {
    console.warn('無法讀取先前的紀錄', error);
  }

  function commit(next, remember = true) {
    if (remember) {
      history.push(visited);
      if (history.length > HISTORY_LIMIT) history.shift();
    }
    setVisited(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(visited)));
    } catch (error) {
      console.warn('無法儲存紀錄', error); // 例如無痕模式；本次瀏覽仍可使用
    }
    listeners.forEach((listener) => listener());
  }

  /** 出現最多次的顏色。 */
  function dominant(colors) {
    const tally = new Map();
    for (const color of colors) tally.set(color, (tally.get(color) ?? 0) + 1);
    return [...tally].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  /**
   * 地區的呈現方式：直接塗過就用該色；否則由下一級推算，
   * 顏色取最多的那一種，strength（0–1）代表走過的比例。
   */
  function status(region) {
    const own = visited.get(region.code);
    let colors = [];
    if (region.level === 'county') {
      colors = region.children.map((town) => status(town).color).filter(Boolean);
    } else if (region.level === 'town') {
      colors = villageColors.get(region.code) ?? [];
    }
    return {
      own,
      color: own ?? dominant(colors),
      count: colors.length,
      total: region.childCount,
      strength: own ? 1 : colors.length / (region.childCount || 1),
    };
  }

  return {
    get size() { return visited.size; },
    get villageCount() { return villageCount; },
    get canUndo() { return history.length > 0; },
    entries: () => [...visited],
    color: (code) => visited.get(code),
    status,

    /** 同色再點一次為清除，不同色則改塗新顏色。 */
    toggle(code, color) {
      const next = new Map(visited);
      if (next.get(code) === color) next.delete(code);
      else next.set(code, color);
      commit(next);
    },
    remove(code) {
      const next = new Map(visited);
      next.delete(code);
      commit(next);
    },
    replace: (entries) => commit(accept(entries)),
    merge: (entries) => commit(new Map([...visited, ...accept(entries)])),
    undo() {
      if (history.length) commit(history.pop(), false);
    },
    onChange(listener) {
      listeners.add(listener);
    },
  };
}
