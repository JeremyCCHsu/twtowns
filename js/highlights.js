// 地圖上的卡片：各鄉鎮市區的代表景點（瀏覽模式），以及使用者加的地標。

import { suggestUrl } from './config.js';

const PHOTO_CREDITS = ['交通部觀光署', '文化部文化資產局'];

/** 第一次用到時才載入 JSON；失敗後可以重試。 */
function lazy(url, convert) {
  let loading;
  return () => {
    loading ??= fetch(url)
      .then((response) => {
        if (!response.ok) throw new Error(`${url}：HTTP ${response.status}`);
        return response.json();
      })
      .then(convert)
      .catch((error) => {
        loading = undefined;
        throw error;
      });
    return loading;
  };
}

/** 鄉鎮市區代碼 → 景點；縣市代碼則對應到代表景點所在的鄉鎮市區代碼。 */
export const loadHighlights = lazy('data/highlights.json', (data) => new Map(Object.entries(data)));

/** 村里代碼 → 景點；與鄉鎮市區的代表景點相同時，對應到該區代碼。約半數村里沒有資料。 */
const loadVillageHighlights = lazy('data/village-highlights.json', (data) => {
  for (const entry of Object.values(data)) {
    if (entry.photo) entry.photo = { url: entry.photo, credit: PHOTO_CREDITS[entry.source] };
  }
  return new Map(Object.entries(data));
});

/** 地區的代表景點：{ highlight, at }，at 是景點所在、要寫在卡片上的地區。沒有資料時為 null。 */
export async function findHighlight(region, regions) {
  const highlights = await loadHighlights();
  if (region.level !== 'village') {
    const at = region.level === 'county' ? regions.byCode.get(highlights.get(region.code)) : region;
    return { highlight: highlights.get(at.code), at };
  }
  const found = (await loadVillageHighlights()).get(region.code);
  if (!found) return null;
  return { highlight: typeof found === 'string' ? highlights.get(found) : found, at: region };
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function link(href, text) {
  const node = element('a', '', text);
  Object.assign(node, { href, target: '_blank', rel: 'noopener' });
  return node;
}

const placeName = (region) => (region.parent ? placeName(region.parent) : '') + region.name;

/** 標記旁的簡介卡；at 是景點所在的地區。 */
export function highlightContent(at, highlight) {
  const { name, kind, intro, photo, approx } = highlight;
  const root = element('article', 'highlight');

  if (photo) {
    const figure = element('figure');
    const image = element('img');
    // 照片直接連到各機關網站；連結失效時整塊拿掉，不留破圖
    image.addEventListener('error', () => figure.remove());
    Object.assign(image, { alt: name, referrerPolicy: 'no-referrer', src: photo.url });
    const credit = element('figcaption');
    credit.append(photo.page ? link(photo.page, photo.credit) : photo.credit);
    figure.append(image, credit);
    root.append(figure);
  }

  const body = element('div');
  const place = placeName(at);
  const query = encodeURIComponent(`${name} ${place}`);
  body.append(
    element('p', 'place', place),
    element('h2', '', name),
    element('span', 'kind', kind),
    ...(intro ? [element('p', 'intro', intro)] : []),
    ...(approx ? [element('p', 'place', '標記為約略位置')] : []),
  );
  const links = element('p', 'links');
  links.append(link(`https://www.google.com/maps/search/?api=1&query=${query}`, '在 Google 地圖開啟'));
  if (at.level === 'village') links.append(link(suggestUrl(place), '推薦其他地點'));
  body.append(links);
  root.append(body);
  return root;
}

/** 沒有景點資料的村里：請使用者推薦。 */
export function emptyContent(region) {
  const root = element('article', 'highlight');
  const body = element('div');
  const button = link(suggestUrl(placeName(region)), '告訴我');
  button.className = 'button primary';
  body.append(
    element('p', 'place', placeName(region.parent)),
    element('h2', '', region.name),
    element('p', 'intro', '這裡還沒有收錄景點或美食。你知道哪裡值得去嗎？'),
    button,
  );
  root.append(body);
  return root;
}

/** 使用者地標的卡片：可以改名、移除；別人分享的地標沒有傳入動作，只供檢視。 */
export function pinContent(pin, town, { onRename, onRemove } = {}) {
  const root = element('article', 'highlight');
  const body = element('div');
  if (!onRename) {
    const url = `https://www.google.com/maps/search/?api=1&query=${pin.lat},${pin.lng}`;
    body.append(
      element('p', 'place', town ? placeName(town) : '海上'),
      element('h2', '', pin.name),
      element('p', 'intro'),
      link(url, '在 Google 地圖開啟'),
    );
    root.append(body);
    return root;
  }

  const name = element('input', 'pin-name');
  Object.assign(name, { type: 'text', value: pin.name, maxLength: 60 });
  name.setAttribute('aria-label', '地標名稱');
  name.addEventListener('change', () => {
    name.value = name.value.trim() || pin.name;
    onRename(name.value);
  });
  name.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) name.blur();
  });

  const position = `${pin.lat.toFixed(5)}, ${pin.lng.toFixed(5)}`;
  const remove = element('button', 'button quiet', '移除地標');
  remove.type = 'button';
  remove.addEventListener('click', onRemove);
  const actions = element('p', 'pin-actions');
  actions.append(
    link(`https://www.google.com/maps/search/?api=1&query=${pin.lat},${pin.lng}`, '在 Google 地圖開啟'),
    remove,
  );
  body.append(
    element('p', 'place', town ? placeName(town) : '海上'),
    name,
    element('p', 'place', position),
    actions,
  );
  root.append(body);
  return root;
}
