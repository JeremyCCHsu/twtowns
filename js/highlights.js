// 地圖上的卡片：各鄉鎮市區的代表景點（瀏覽模式），以及使用者加的地標。

let loading;
/**
 * 第一次進入瀏覽模式時才載入；失敗後可以重試。
 * 回傳 鄉鎮市區代碼 → 景點；縣市代碼則對應到代表景點所在的鄉鎮市區代碼。
 */
export function loadHighlights() {
  loading ??= fetch('data/highlights.json')
    .then((response) => {
      if (!response.ok) throw new Error(`highlights.json：HTTP ${response.status}`);
      return response.json();
    })
    .then((data) => new Map(Object.entries(data)))
    .catch((error) => {
      loading = undefined;
      throw error;
    });
  return loading;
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

/** 標記旁的簡介卡。 */
export function highlightContent(town, highlight) {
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
  const place = `${town.parent.name}${town.name}`;
  const query = encodeURIComponent(`${name} ${place}`);
  body.append(
    element('p', 'place', place),
    element('h2', '', name),
    element('span', 'kind', kind),
    element('p', 'intro', intro),
    ...(approx ? [element('p', 'place', '標記為約略位置')] : []),
    link(`https://www.google.com/maps/search/?api=1&query=${query}`, '在 Google 地圖開啟'),
  );
  root.append(body);
  return root;
}

/** 使用者地標的卡片：可以改名、移除。 */
export function pinContent(pin, town, { onRename, onRemove }) {
  const root = element('article', 'highlight');
  const body = element('div');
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
    element('p', 'place', town ? `${town.parent.name}${town.name}` : '海上'),
    name,
    element('p', 'place', position),
    actions,
  );
  root.append(body);
  return root;
}
