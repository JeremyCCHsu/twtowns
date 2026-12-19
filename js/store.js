// 足跡紀錄：哪些地區塗了什麼顏色。自動存到 localStorage，支援復原。

import { isVillageCode, townCodeOf } from './regions.js';

export const COLORS = [
  { id: 'blue', name: '海藍', hex: '#2f82ba' },
  { id: 'green', name: '茶綠', hex: '#5c9c58' },
  { id: 'red', name: '磚紅', hex: '#d9513c' },
  { id: 'yellow', name: '明黃', hex: '#f0c02e' },
];
const HEX = new Map([
  ...COLORS.map((c) => [c.id, c.hex]),
  // 早期版本的固定色，已存的紀錄與匯出檔可能還在使用
  ['amber', '#efa92f'],
  ['purple', '#8a6cb9'],
]);

/**
 * 紀錄裡的顏色是上面的 id，或自訂顏色的色碼（#rrggbb）。
 * 回傳統一後的寫法；無法辨識則為 null。
 */
export function parseColor(value) {
  if (typeof value !== 'string') return null;
  const color = value.trim().toLowerCase();
  if (HEX.has(color)) return color;
  if (color === 'pink') return '#e0719b'; // 同上，當時改成以色碼記錄
  return /^#?[0-9a-f]{6}$/.test(color) ? `#${color.replace('#', '')}` : null;
}

export const toHex = (color) => HEX.get(color) ?? color;

const KEY = 'tw368.visited';
const PINS_KEY = 'tw368.pins';
const HISTORY_LIMIT = 100;

const samePlace = (a, b) => Math.abs(a.lng - b.lng) < 1e-4 && Math.abs(a.lat - b.lat) < 1e-4;

/**
 * shared 是別人分享的 { entries, pins }：只供檢視，不讀寫自己的紀錄，所有更動都會被忽略。
 */
export function createStore(regions, shared = null) {
  /**
   * 地區代碼 → 顏色 id。縣市、鄉鎮市區、村里共用一張表。
   * 鄉鎮市區有顏色代表「整區塗滿」，也就是底下每個沒有另外記錄的村里都是這個顏色。
   */
  let visited = new Map();
  /** 鄉鎮市區代碼 → 該區已塗色村里的顏色清單。由 visited 推得。 */
  let villageColors = new Map();
  let villageCount = 0;
  /** 使用者加的地標：{ id, name, lng, lat }。 */
  let pins = [];
  let nextPinId = 1;
  const history = [];
  const listeners = new Set();

  // 村里界可能還沒載入，所以村里只檢查代碼格式與所屬鄉鎮市區
  const known = (code) =>
    regions.byCode.has(code) || (isVillageCode(code) && regions.byCode.has(townCodeOf(code)));
  const accept = (entries) =>
    new Map(
      entries
        .map(([code, color]) => [code, parseColor(color)])
        .filter(([code, color]) => known(code) && color),
    );

  function setVisited(next) {
    visited = next;
    villageColors = new Map();
    villageCount = 0;
    for (const [code, color] of visited) {
      if (!isVillageCode(code)) continue;
      const town = townCodeOf(code);
      if (villageColors.has(town)) villageColors.get(town).push(color);
      else villageColors.set(town, [color]);
    }
    for (const town of regions.towns) villageCount += status(town).count;
  }

  try {
    setVisited(
      accept(shared?.entries ?? Object.entries(JSON.parse(localStorage.getItem(KEY) ?? '{}'))),
    );
  } catch (error) {
    console.warn('無法讀取先前的紀錄', error);
  }

  const acceptPins = (list) =>
    list
      .filter((pin) => Number.isFinite(pin?.lng) && Number.isFinite(pin?.lat))
      .map(({ name, lng, lat }) => ({ id: nextPinId++, name: String(name || '地標'), lng, lat }));

  try {
    pins = acceptPins(shared?.pins ?? JSON.parse(localStorage.getItem(PINS_KEY) ?? '[]'));
  } catch (error) {
    console.warn('無法讀取先前的地標', error);
  }

  function commit(nextVisited, nextPins = pins, remember = true) {
    if (shared) return;
    if (remember) {
      history.push([visited, pins]);
      if (history.length > HISTORY_LIMIT) history.shift();
    }
    setVisited(nextVisited);
    pins = nextPins;
    try {
      localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(visited)));
      localStorage.setItem(
        PINS_KEY,
        JSON.stringify(pins.map(({ name, lng, lat }) => ({ name, lng, lat }))),
      );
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
   * 縣市直接上色不代表走過底下每個鄉鎮市區，所以 count 仍照實計算。
   */
  function status(region) {
    const own = visited.get(region.code);
    let colors = [];
    if (region.level === 'county') {
      colors = region.children.map((town) => status(town).color).filter(Boolean);
    } else if (region.level === 'town') {
      colors = villageColors.get(region.code) ?? [];
    }
    const total = region.childCount;
    const count = own && region.level === 'town' ? total : colors.length;
    return {
      own,
      color: own ?? dominant(colors),
      count,
      total,
      strength: own ? 1 : count / (total || 1),
    };
  }

  function assign(map, code, color) {
    if (color) map.set(code, color);
    else map.delete(code);
  }

  function setTown(map, town, color) {
    for (const code of [...map.keys()]) {
      if (isVillageCode(code) && townCodeOf(code) === town.code) map.delete(code);
    }
    assign(map, town.code, color);
  }

  /** 只在村里界載入後呼叫，此時 parent.children 是完整的。 */
  function setVillage(map, village, color) {
    const town = village.parent;
    const whole = map.get(town.code);
    if (whole) {
      // 從「整區塗滿」改成逐里記錄，才能單獨改動其中一個
      map.delete(town.code);
      for (const { code } of town.children) if (!map.has(code)) map.set(code, whole);
    }
    assign(map, village.code, color);
    const colors = new Set(town.children.map(({ code }) => map.get(code)));
    if (colors.size === 1 && !colors.has(undefined)) setTown(map, town, [...colors][0]);
  }

  return {
    get isEmpty() { return !visited.size && !pins.length; },
    get pins() { return pins; },
    get villageCount() { return villageCount; },
    get canUndo() { return history.length > 0; },
    entries: () => [...visited],
    /** 直接記錄在該地區上的顏色，不含推算；匯出用。 */
    recorded: (code) => visited.get(code),
    get hasVillages() { return villageColors.size > 0; },
    /** 村里的顏色：自己的，或所屬鄉鎮市區整區塗滿的顏色。 */
    villageColor: (code) => visited.get(code) ?? visited.get(townCodeOf(code)),
    status,

    /** color 為 null 時清除。回傳是否有改變。 */
    set(region, color) {
      const next = new Map(visited);
      if (region.level === 'village') setVillage(next, region, color);
      else if (region.level === 'town') setTown(next, region, color);
      else assign(next, region.code, color);
      const changed =
        next.size !== visited.size || [...next].some(([code, value]) => visited.get(code) !== value);
      if (changed) commit(next);
      return changed;
    },
    /** 同色再點一次為清除，不同色則改塗新顏色。 */
    toggle(region, color) {
      const current =
        region.level === 'village' ? this.villageColor(region.code) : visited.get(region.code);
      this.set(region, current === color ? null : color);
    },
    /** 加入地標；同一個位置（約 10 公尺內）已有地標時回傳原有的那一個。 */
    addPin(pin) {
      const near = pins.find((p) => samePlace(p, pin));
      if (near) return near;
      const [added] = acceptPins([pin]);
      commit(visited, [...pins, added]);
      return added;
    },
    renamePin: (id, name) =>
      commit(visited, pins.map((pin) => (pin.id === id ? { ...pin, name } : pin))),
    removePin: (id) => commit(visited, pins.filter((pin) => pin.id !== id)),

    replace: (entries, newPins = []) => commit(accept(entries), acceptPins(newPins)),
    merge(entries, newPins = []) {
      const added = acceptPins(newPins).filter((pin) => !pins.some((p) => samePlace(p, pin)));
      commit(new Map([...visited, ...accept(entries)]), [...pins, ...added]);
    },
    undo() {
      if (history.length) commit(...history.pop(), false);
    },
    onChange(listener) {
      listeners.add(listener);
    },
  };
}
