// 足跡紀錄：哪些地區塗了什麼顏色。自動存到 localStorage，支援復原。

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
  /** 地區代碼 → 顏色 id。縣市與鄉鎮市區共用一張表。 */
  let visited = new Map();
  const history = [];
  const listeners = new Set();

  const accept = (entries) =>
    new Map(entries.filter(([code, color]) => regions.byCode.has(code) && HEX[color]));

  try {
    visited = accept(Object.entries(JSON.parse(localStorage.getItem(KEY) ?? '{}')));
  } catch (error) {
    console.warn('無法讀取先前的紀錄', error);
  }

  function commit(next, remember = true) {
    if (remember) {
      history.push(visited);
      if (history.length > HISTORY_LIMIT) history.shift();
    }
    visited = next;
    try {
      localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(visited)));
    } catch (error) {
      console.warn('無法儲存紀錄', error); // 例如無痕模式；本次瀏覽仍可使用
    }
    listeners.forEach((listener) => listener());
  }

  return {
    get size() { return visited.size; },
    get canUndo() { return history.length > 0; },
    entries: () => [...visited],
    color: (code) => visited.get(code),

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

    /**
     * 縣市的呈現方式：直接塗過就用該色；否則依走過的鄉鎮市區推算，
     * 顏色取最多的那一種，深淺代表比例。
     */
    county(region) {
      const own = visited.get(region.code);
      const tally = new Map();
      let count = 0;
      for (const town of region.towns) {
        const color = visited.get(town.code);
        if (!color) continue;
        count += 1;
        tally.set(color, (tally.get(color) ?? 0) + 1);
      }
      const main = [...tally].sort((a, b) => b[1] - a[1])[0]?.[0];
      return {
        own,
        color: own ?? main,
        count,
        total: region.towns.length,
        strength: own ? 1 : count / region.towns.length,
      };
    },

    onChange(listener) {
      listeners.add(listener);
    },
  };
}
