// 分享：把足跡壓縮後放進網址的 # 後面。瀏覽器不會把這一段送到伺服器，資料只存在連結本身。

import { isVillageCode, townCodeOf } from './regions.js';
import { parseColor } from './store.js';

const PREFIX = '#s=';
const MAX_LINK = 200_000;
const MAX_DATA = 2_000_000; // 解壓縮後的上限，避免惡意連結塞爆瀏覽器
const MAX_PINS = 500;
export const MAX_NAME = 20;

const LEVELS = ['county', 'town', 'village'];

/**
 * 代碼依上一級分組，組內記錄與前一個代碼的差，例如
 *   63000010、63000020 → 「63000:10,10」
 * 連續的代碼會變成重複的數字，壓縮後很小。
 */
function packCodes(codes) {
  const groups = new Map();
  for (const code of [...codes].sort()) {
    const parent = isVillageCode(code) ? townCodeOf(code) : code.length === 8 ? code.slice(0, 5) : '';
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(Number(code.slice(parent.length)));
  }
  return [...groups]
    .map(([parent, numbers]) => `${parent}:${numbers.map((n, i) => n - (numbers[i - 1] ?? 0)).join(',')}`)
    .join(';');
}

function unpackCodes(text) {
  return text.split(';').flatMap((group) => {
    const [parent, deltas = ''] = group.split(':');
    const digits = parent ? 3 : 5;
    let number = 0;
    return deltas.split(',').map((delta) => {
      number += Number(delta);
      return parent + String(number).padStart(digits, '0');
    });
  });
}

const toBase64 = (bytes) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
};
const fromBase64 = (text) =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));

async function pipe(bytes, transform, limit = Infinity) {
  const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) throw new Error('分享的資料過大');
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** 產生分享連結。pins 由呼叫端決定要不要帶入，因為可能包含私人位置。 */
export async function shareUrl({ entries, pins = [], level, name = '' }) {
  const colors = {};
  for (const [code, color] of entries) (colors[color] ??= []).push(code);
  const data = {
    v: 1,
    l: LEVELS.indexOf(level),
    c: Object.fromEntries(Object.entries(colors).map(([color, codes]) => [color, packCodes(codes)])),
  };
  if (name) data.n = name;
  if (pins.length) data.p = pins.map((pin) => [pin.name, pin.lng, pin.lat]);
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const packed = await pipe(bytes, new CompressionStream('deflate-raw'));
  return `${location.origin}${location.pathname}${PREFIX}${toBase64(packed)}`;
}

/** 讀取目前網址裡的分享內容。沒有則為 null；連結損毀時丟出錯誤。 */
export async function readShared() {
  if (!location.hash.startsWith(PREFIX)) return null;
  const text = location.hash.slice(PREFIX.length);
  if (text.length > MAX_LINK) throw new Error('分享連結過長');
  const bytes = await pipe(fromBase64(text), new DecompressionStream('deflate-raw'), MAX_DATA);
  const data = JSON.parse(new TextDecoder().decode(bytes));
  if (data.v !== 1) throw new Error('不支援的分享格式');
  // 內容來自別人，代碼與顏色在建立 store 時還會逐筆檢查
  return {
    name: String(data.n ?? '').slice(0, MAX_NAME),
    level: LEVELS[data.l] ?? 'town',
    entries: Object.entries(data.c ?? {}).flatMap(([color, codes]) =>
      parseColor(color) ? unpackCodes(String(codes)).map((code) => [code, color]) : []),
    pins: (Array.isArray(data.p) ? data.p : []).slice(0, MAX_PINS).map(([name, lng, lat]) => ({
      name: String(name).slice(0, 60),
      lng: Number(lng),
      lat: Number(lat),
    })),
  };
}

export const shareTitle = (name) => `${name || '我'}的臺灣足跡`;
