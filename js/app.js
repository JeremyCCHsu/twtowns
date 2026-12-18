// 介面：把側欄、搜尋、檔案操作接到地圖與紀錄上。

import { createMap } from './map.js';
import { loadRegions } from './regions.js';
import { COLORS, HEX, createStore } from './store.js';
import { fromYaml, toYaml } from './yaml-io.js';

const $ = (id) => document.getElementById(id);

// ---- 偏好設定（顏色、行政等級、圖層） ----

const SETTINGS_KEY = 'tw368.settings';
const settings = {
  color: COLORS[0].id,
  level: 'town',
  basemap: 'none',
  peaks: true,
  freeway: false,
  hsr: true,
  tra: true,
  afr: true,
};
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}'));
} catch { /* 設定損毀時使用預設值 */ }
if (!HEX[settings.color]) settings.color = COLORS[0].id;

function saveSetting(key, value) {
  settings[key] = value;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch { /* 無法儲存時仍可使用 */ }
}

let toastTimer;
function toast(message, duration = 3500) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  if (duration) toastTimer = setTimeout(() => { $('toast').hidden = true; }, duration);
}

const LEVEL_HINTS = {
  county: '點縣市上色，再點一次清除',
  town: '點鄉鎮市區，展開裡面的村里',
  village: '點村里上色，再點一次清除',
};

async function start() {
  const regions = await loadRegions();
  const store = createStore(regions);
  let selected = null;
  let focus = null; // 鄉鎮市區層級中展開的那一區

  const view = await createMap(regions, {
    onPick(region) {
      if (settings.level !== 'town') {
        store.toggle(region.code, settings.color);
        select(region);
      } else if (region.level === 'village') {
        store.toggle(region.code, settings.color); // 卡片維持在整區，顯示走過的比例
      } else if (region !== focus) {
        openTown(region);
        view.reveal(region);
      }
    },
    onHover(text, point) {
      const tip = $('tooltip');
      tip.hidden = !text;
      if (!text) return;
      tip.textContent = text;
      const flip = point.x > innerWidth - 200;
      tip.style.transform =
        `translate(${point.x + (flip ? -12 : 14)}px, ${point.y + 14}px) translateX(${flip ? -100 : 0}%)`;
    },
  });

  // ---- 選取的地區 ----

  function select(region) {
    selected = region;
    view.select(region);
    renderCard();
  }

  function renderCard() {
    $('card').hidden = !selected;
    if (!selected) return;
    const { level, name, parent } = selected;
    const { own, count, total } = store.status(selected);
    $('card-name').textContent = name;
    $('card-detail').textContent = {
      county: () => `走過 ${count}/${total} 個鄉鎮市區`,
      town: () => `${parent.name}　走過 ${count}/${total} 村里`,
      village: () => `${parent.parent.name} ${parent.name}`,
    }[level]();
    const whole = level === 'town' ? `整${name.at(-1)}` : ''; // 整區、整鄉、整鎮、整市
    $('card-paint').textContent = own ? `清除${whole}` : `${whole}上色`;
    $('card-paint').classList.toggle('primary', !own);
  }

  $('card-paint').addEventListener('click', () => {
    if (store.color(selected.code)) store.remove(selected.code);
    else store.toggle(selected.code, settings.color);
  });
  $('card-close').addEventListener('click', () => (focus ? openTown(null) : select(null)));

  // ---- 行政等級 ----

  let villagesReady;
  let villagesShown = false;
  /** 載入村里界並放上地圖；重複呼叫只會做一次，失敗後可以重試。 */
  function ensureVillages() {
    villagesReady ??= regions.loadVillages().then(
      () => {
        view.addVillages();
        villagesShown = true;
        view.paint(store);
      },
      (error) => {
        villagesReady = undefined;
        throw error;
      },
    );
    return villagesReady;
  }

  async function needVillages() {
    if (villagesShown) return;
    toast('正在載入村里界…', 0);
    try {
      await ensureVillages();
      $('toast').hidden = true;
    } catch (error) {
      console.error(error);
      toast('村里界載入失敗，請檢查網路後再試一次。', 6000);
    }
  }

  /** 展開某個鄉鎮市區的村里；傳入 null 則收合。 */
  function openTown(town) {
    focus = town;
    $('hint').textContent = LEVEL_HINTS[town ? 'village' : 'town'];
    view.setLevel('town', focus);
    view.paint(store);
    select(town);
    if (town) needVillages();
  }

  function setLevel(level) {
    saveSetting('level', level);
    document.querySelector(`input[name="level"][value="${level}"]`).checked = true;
    $('hint').textContent = LEVEL_HINTS[level];
    focus = null;
    select(null);
    view.setLevel(level);
    view.paint(store);
    if (level === 'village') needVillages();
  }
  for (const radio of document.querySelectorAll('input[name="level"]')) {
    radio.addEventListener('change', () => setLevel(radio.value));
  }

  // ---- 顏色 ----

  for (const { id, name, hex } of COLORS) {
    const label = document.createElement('label');
    label.className = 'swatch';
    label.title = name;
    label.style.setProperty('--swatch', hex);
    const input = document.createElement('input');
    Object.assign(input, { type: 'radio', name: 'color', value: id, checked: id === settings.color });
    input.setAttribute('aria-label', name);
    input.addEventListener('change', () => saveSetting('color', id));
    label.append(input, document.createElement('i'));
    $('swatches').append(label);
  }
  $('undo').addEventListener('click', () => store.undo());

  // ---- 圖層 ----

  for (const box of document.querySelectorAll('[data-layer]')) {
    const name = box.dataset.layer;
    box.checked = settings[name];
    view.setOverlay(name, box.checked);
    box.addEventListener('change', () => {
      saveSetting(name, box.checked);
      view.setOverlay(name, box.checked);
    });
  }

  $('basemap').value = settings.basemap;
  if (!$('basemap').value) $('basemap').value = 'none';
  $('basemap').addEventListener('change', () => {
    saveSetting('basemap', $('basemap').value);
    view.setBasemap(settings.basemap);
    view.paint(store);
  });

  // ---- 手機版底部面板 ----

  const panel = $('panel');
  $('panel-toggle').addEventListener('click', () => {
    const open = panel.classList.toggle('open');
    $('panel-toggle').setAttribute('aria-expanded', open);
  });
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--panel-height', `${panel.offsetHeight}px`);
  }).observe(panel);

  // ---- 搜尋 ----

  const input = $('search');
  const list = $('results');
  let matches = [];
  let active = 0;

  function closeResults() {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }

  function highlight(index) {
    active = index;
    [...list.children].forEach((item, i) => item.setAttribute('aria-selected', i === active));
    list.children[active]?.scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', `result-${active}`);
  }

  function renderResults() {
    if (!input.value.trim()) return closeResults();
    matches = regions.search(input.value);
    list.replaceChildren(
      ...matches.map((region, i) => {
        const item = document.createElement('li');
        item.id = `result-${i}`;
        item.setAttribute('role', 'option');
        const detail = document.createElement('small');
        detail.textContent = region.parent
          ? [region.parent.parent?.name, region.parent.name].filter(Boolean).join(' ')
          : '縣市';
        item.append(region.name, detail);
        const { color } = store.status(region);
        if (color) {
          const dot = document.createElement('i');
          dot.style.background = HEX[color];
          item.append(dot);
        }
        // 用 pointerdown 的 preventDefault 保住輸入框焦點，選取則等 click，捲動清單才不會誤選
        item.addEventListener('pointerdown', (event) => event.preventDefault());
        item.addEventListener('click', () => choose(region));
        return item;
      }),
    );
    list.hidden = false;
    list.scrollTop = 0;
    input.setAttribute('aria-expanded', 'true');
    if (matches.length) {
      highlight(0);
    } else {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = '找不到符合的地名';
      list.append(empty);
    }
  }

  function choose(region) {
    input.value = region.name;
    closeResults();
    input.blur();
    setLevel(region.level);
    if (region.level === 'town') openTown(region);
    else select(region);
    view.flyTo(region);
  }

  input.addEventListener('input', renderResults);
  input.addEventListener('focus', () => { input.select(); renderResults(); });
  input.addEventListener('blur', closeResults);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return; // 注音、拼音選字時的 Enter 不算
    if (event.key === 'Escape') return closeResults();
    if (list.hidden || !matches.length) return;
    if (event.key === 'ArrowDown') highlight((active + 1) % matches.length);
    else if (event.key === 'ArrowUp') highlight((active - 1 + matches.length) % matches.length);
    else if (event.key === 'Enter') choose(matches[active]);
    else return;
    event.preventDefault();
  });

  // ---- 匯出、匯入、清除 ----

  $('export').addEventListener('click', async () => {
    let yaml;
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((n) => String(n).padStart(2, '0')).join('-');
    try {
      yaml = await toYaml(store, regions, date);
    } catch (error) {
      console.error(error);
      toast('匯出需要村里界資料，但載入失敗，請檢查網路後再試一次。', 6000);
      return;
    }
    const blob = new Blob([yaml], { type: 'application/yaml' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `tw368-${date}.yaml`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  });

  $('import').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', async () => {
    const [file] = $('file').files;
    $('file').value = ''; // 讓同一個檔案可以再選一次
    if (!file) return;
    let result;
    try {
      result = await fromYaml(await file.text(), regions, settings.color);
    } catch (error) {
      toast(error.message, 6000);
      return;
    }
    const { entries, problems } = result;
    if (!entries.length) {
      toast(problems[0] ?? '檔案裡沒有任何足跡。', 6000);
      return;
    }
    const amount = (level) =>
      entries.filter(([code]) => regions.byCode.get(code).level === level).length;
    const parts = [['village', '村里'], ['town', '鄉鎮市區'], ['county', '縣市']]
      .filter(([level]) => amount(level))
      .map(([level, name]) => `${amount(level)} 個${name}`);
    $('import-summary').textContent = `「${file.name}」裡有 ${parts.join('、')}。`;
    $('import-problems').hidden = !problems.length;
    $('import-problems').open = false;
    $('import-problems').querySelector('summary').textContent = `${problems.length} 個項目需要留意`;
    $('import-problems').querySelector('ul').replaceChildren(
      ...problems.map((text) => Object.assign(document.createElement('li'), { textContent: text })),
    );

    const dialog = $('import-dialog');
    dialog.returnValue = 'cancel';
    dialog.showModal();
    dialog.addEventListener('close', () => {
      if (dialog.returnValue === 'replace') store.replace(entries);
      else if (dialog.returnValue === 'merge') store.merge(entries);
      else return;
      toast('已匯入，按「復原」可還原。');
    }, { once: true });
  });

  $('clear').addEventListener('click', () => {
    store.replace([]);
    toast('已全部清除，按「復原」可還原。');
  });

  // ---- 畫面同步 ----

  function render() {
    view.paint(store);
    const towns = regions.towns.filter((town) => store.status(town).color).length;
    const counties = regions.counties.filter((county) => store.status(county).color).length;
    $('town-count').textContent = towns;
    $('county-count').textContent = counties;
    $('village-count').textContent = store.villageCount.toLocaleString();
    $('meter').style.width = `${(towns / regions.towns.length) * 100}%`;
    $('undo').disabled = !store.canUndo;
    $('clear').disabled = !store.size;
    $('export').disabled = !store.size;
    renderCard();
  }

  store.onChange(render);
  $('village-total').textContent = `/ ${regions.villageTotal.toLocaleString()} 村里`;
  setLevel(LEVEL_HINTS[settings.level] ? settings.level : 'town');
  view.setBasemap($('basemap').value);
  render();
  window.tw368 = { view, store, regions };

  // 先讓地圖顯示出來，再於背景載入村里界；失敗沒關係，實際用到時會再試一次
  ensureVillages().catch((error) => console.warn('村里界預先載入失敗', error));
}

start().catch((error) => {
  console.error(error);
  toast('地圖載入失敗，請重新整理頁面；若仍無法顯示，請確認瀏覽器支援 WebGL。', 0);
});
