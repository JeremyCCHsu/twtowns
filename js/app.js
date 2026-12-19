// 介面：把側欄、搜尋、檔案操作接到地圖與紀錄上。

import { highlightContent, loadHighlights, pinContent } from './highlights.js';
import { createMap } from './map.js';
import { loadPlaces, parseLocation, searchOnline, searchPlaces } from './places.js';
import { loadRegions } from './regions.js';
import {
  COLORS, DEFAULT_COLOR, DEFAULT_CUSTOM, createStore, parseColor, toHex,
} from './store.js';
import { fromYaml, toYaml } from './yaml-io.js';

const $ = (id) => document.getElementById(id);

// ---- 偏好設定（模式、顏色、行政等級、圖層） ----

const SETTINGS_KEY = 'tw368.settings';
const settings = {
  mode: 'paint',
  color: DEFAULT_COLOR, // 調色盤的 id，或 'custom'
  customColor: DEFAULT_CUSTOM,
  villages: true,
  level: 'town',
  basemap: 'none',
  pins: true,
  peaks: true,
  freeway: false,
  hsr: true,
  tra: true,
  afr: true,
};
try {
  const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
  if (!('customColor' in saved)) {
    // 舊版會把當時的預設色（磚紅）一併存下，改用新的預設色；莓粉則變成自訂顏色
    if (saved.color === 'red') delete saved.color;
    if (saved.color === 'pink') saved.color = 'custom';
  }
  Object.assign(settings, saved);
} catch { /* 設定損毀時使用預設值 */ }
if (settings.color !== 'custom' && !COLORS.some((c) => c.id === settings.color)) {
  settings.color = DEFAULT_COLOR;
}
settings.customColor = parseColor(settings.customColor) ?? DEFAULT_CUSTOM;

/** 目前用來上色的顏色。 */
const paintColor = () => (settings.color === 'custom' ? settings.customColor : settings.color);

const browsing = () => settings.mode === 'browse';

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
  town: '點一下整區上色；放大後可逐里點選',
  village: '點村里上色，再點一次清除',
};
const TOWN_ONLY_HINT = '點鄉鎮市區上色，再點一次清除'; // 關閉村里時
const BROWSE_HINT = '點鄉鎮市區，看當地的代表景點或小吃';

async function start() {
  const regions = await loadRegions();
  const store = createStore(regions);
  let selected = null;
  let expanded = null; // 選取的鄉鎮市區夠大時，會展開成可逐里點選
  let villagesShown = false;
  let openPin = null; // 卡片開著的地標 id

  const view = await createMap(regions, {
    onPick(region) {
      if (browsing()) browse(region);
      else if (region.level === 'town') {
        pickTown(region);
      } else {
        store.toggle(region, paintColor());
        if (settings.level !== 'town') select(region); // 逐里點選時，卡片維持在整區
      }
    },
    onPickPin: (id) => showPin(id),
    onMoveEnd: syncExpanded,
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

  // ---- 模式 ----

  function setMode(mode) {
    saveSetting('mode', mode);
    document.querySelector(`input[name="mode"][value="${mode}"]`).checked = true;
    document.body.classList.toggle('browsing', browsing());
    select(null);
    renderHint();
    if (browsing()) loadHighlights().catch(() => {}); // 先載入；失敗時等點選再提示
  }
  for (const radio of document.querySelectorAll('input[name="mode"]')) {
    radio.addEventListener('change', () => setMode(radio.value));
  }

  function renderHint() {
    if (browsing()) $('hint').textContent = BROWSE_HINT;
    else if (settings.level === 'town' && !settings.villages) $('hint').textContent = TOWN_ONLY_HINT;
    else $('hint').textContent = LEVEL_HINTS[expanded ? 'village' : settings.level];
  }

  /** 瀏覽模式：不改動紀錄。村里以所屬的鄉鎮市區為準，縣市只顯示進度。 */
  async function browse(region, zoom = false) {
    const town = region.level === 'village' ? region.parent : region;
    select(town);
    if (town.level === 'county') {
      if (zoom) view.flyTo(town);
      return;
    }
    let highlights;
    try {
      highlights = await loadHighlights();
    } catch (error) {
      console.error(error);
      toast('景點資料載入失敗，請檢查網路後再試一次。', 6000);
      return;
    }
    if (selected !== town || !browsing()) return; // 等待期間已改選別處
    const highlight = highlights.get(town.code);
    view.showPopup(highlight, highlightContent(town, highlight), {
      region: zoom ? town : null,
      onClose: () => select(null),
    });
  }

  // ---- 選取的地區 ----

  function select(region) {
    view.hidePopup();
    openPin = null;
    selected = region;
    view.select(region);
    syncExpanded();
    renderCard();
  }

  function renderCard() {
    // 瀏覽模式的鄉鎮市區由地圖上的簡介卡呈現
    $('card').hidden = !selected || (browsing() && selected.level === 'town');
    if ($('card').hidden) return;
    const { level, name, parent } = selected;
    const { count, total } = store.status(selected);
    $('card-name').textContent = name;
    $('card-detail').textContent = {
      county: () => `走過 ${count}/${total} 個鄉鎮市區`,
      town: () => (settings.villages ? `${parent.name}　走過 ${count}/${total} 村里` : parent.name),
      village: () => `${parent.parent.name} ${parent.name}`,
    }[level]();
    const whole = level === 'town' ? `整${name.at(-1)}` : ''; // 整區、整鄉、整鎮、整市
    $('card-paint').textContent = isPainted(selected) ? `清除${whole}` : `${whole}上色`;
    $('card-paint').classList.toggle('primary', !isPainted(selected));
    $('card-paint').hidden = browsing();
    $('card-zoom').hidden = level !== 'town' || !settings.villages || expanded === selected;
  }

  /** 卡片按鈕該顯示「清除」：縣市看有沒有直接上色，鄉鎮市區看是否每個里都塗了。 */
  function isPainted(region) {
    if (region.level === 'village') return Boolean(store.villageColor(region.code));
    const { own, count, total } = store.status(region);
    return Boolean(own) || (region.level === 'town' && count === total);
  }

  $('card-paint').addEventListener('click', () =>
    store.set(selected, isPainted(selected) ? null : paintColor()));
  $('card-zoom').addEventListener('click', () => view.flyTo(selected));
  $('card-close').addEventListener('click', () => select(null));

  /**
   * 在鄉鎮市區層級點到某一區。空白的直接整區上色；已有紀錄的先選取，再點一次才改動，
   * 而且只走過部分村里的區不會被整區覆蓋，改為放大讓使用者逐里點選。
   */
  function pickTown(town) {
    const { count, total } = store.status(town);
    const again = town === selected;
    if (again && settings.villages && view.fillsView(town)) return; // 已經（或即將）展開，點到的是沒有村里的地方
    select(town);
    if (count === 0) store.set(town, paintColor());
    else if (count < total) {
      if (settings.villages && !view.fillsView(town)) view.flyTo(town);
    } else if (again) store.toggle(town, paintColor());
  }

  // ---- 地標 ----

  function showPin(id, minZoom) {
    const pin = store.pins.find((p) => p.id === id);
    if (!pin) return;
    select(null);
    openPin = id;
    const content = pinContent(pin, regions.townAt(pin.lng, pin.lat), {
      onRename: (name) => store.renamePin(id, name),
      onRemove: () => {
        store.removePin(id);
        toast('已移除地標，按「復原」可還原。');
      },
    });
    view.showPopup(pin, content, { minZoom, marker: false, onClose: () => { openPin = null; } });
  }

  /** 在選定的地點放上地標並移過去。 */
  function markPlace({ name, lng, lat }) {
    if (!settings.pins) document.querySelector('[data-layer="pins"]').click(); // 圖層關著就看不到
    const pin = store.addPin({ name: name ?? '地標', lng, lat });
    showPin(pin.id, 14);
  }

  // ---- 行政等級 ----

  let villagesReady;
  /** 載入村里界並放上地圖；重複呼叫只會做一次，失敗後可以重試。 */
  function ensureVillages() {
    villagesReady ??= regions.loadVillages().then(
      () => {
        view.addVillages();
        villagesShown = true;
        view.paint(store);
        syncExpanded();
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

  /** 選取的鄉鎮市區在畫面上夠大就展開村里，縮小後收合。 */
  function syncExpanded() {
    if (settings.level !== 'town') return;
    const fits = settings.villages && !browsing() && selected?.level === 'town' && view.fillsView(selected);
    if (fits) needVillages();
    const next = fits && villagesShown ? selected : null;
    if (next === expanded) return;
    expanded = next;
    renderHint();
    view.setLevel('town', expanded);
    view.paint(store);
    renderCard();
  }

  function setLevel(level) {
    saveSetting('level', level);
    document.querySelector(`input[name="level"][value="${level}"]`).checked = true;
    expanded = null;
    renderHint();
    view.setLevel(level);
    view.paint(store);
    select(null);
    if (level === 'village') needVillages();
  }
  /** 關閉村里：只用縣市與鄉鎮市區兩級。已有的村里紀錄會保留，仍反映在顏色深淺上。 */
  function setVillages(enabled) {
    saveSetting('villages', enabled);
    $('villages').checked = enabled;
    $('village-level').hidden = !enabled;
    $('village-score').hidden = !enabled;
    view.setVillageProgress(enabled);
    if (!enabled && settings.level === 'village') {
      setLevel('town');
    } else {
      syncExpanded();
      view.paint(store);
      renderHint();
      renderCard();
    }
    // 先在背景載入村里界；失敗沒關係，實際用到時會再試一次
    if (enabled) ensureVillages().catch((error) => console.warn('村里界預先載入失敗', error));
  }
  $('villages').addEventListener('change', () => setVillages($('villages').checked));

  for (const radio of document.querySelectorAll('input[name="level"]')) {
    radio.addEventListener('change', () => setLevel(radio.value));
  }

  // ---- 顏色 ----

  for (const { id, name, hex } of [
    ...COLORS,
    { id: 'custom', name: '自訂顏色（再點一次更換）', hex: settings.customColor },
  ]) {
    const label = document.createElement('label');
    label.className = `swatch ${id}`;
    label.title = name;
    label.style.setProperty('--swatch', hex);
    const input = document.createElement('input');
    Object.assign(input, { type: 'radio', name: 'color', value: id, checked: id === settings.color });
    input.setAttribute('aria-label', name);
    input.addEventListener('change', () => saveSetting('color', id));
    label.append(input, document.createElement('i'));
    if (id === 'custom') label.append(customPicker(label, input));
    $('swatches').append(label);
  }
  /** 系統選色器。第一次選到自訂顏色，或已選取時再點一次，就會打開。 */
  function customPicker(label, radio) {
    const picker = document.createElement('input');
    Object.assign(picker, { type: 'color', value: settings.customColor, tabIndex: -1 });
    picker.setAttribute('aria-label', '選擇自訂顏色');
    picker.addEventListener('input', () => {
      saveSetting('customColor', picker.value);
      label.style.setProperty('--swatch', picker.value);
    });
    picker.addEventListener('click', (event) => event.stopPropagation());
    radio.addEventListener('click', () => {
      // click 早於 change，此時 settings.color 還是點選前的顏色
      if (settings.color !== 'custom' && settings.customPicked) return;
      saveSetting('customPicked', true);
      picker.click();
    });
    return picker;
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
  let options = []; // 可選取的項目：{ node, run }
  let active = 0;
  let places = []; // 內建的景點資料，第一次使用搜尋時載入
  let online = null; // 線上搜尋的結果：{ query, state, places }

  function closeResults() {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }

  function highlight(index) {
    active = index;
    options.forEach(({ node }, i) => node.setAttribute('aria-selected', i === active));
    options[active]?.node.scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', `result-${active}`);
  }

  function addRow(className, ...content) {
    const row = document.createElement('li');
    row.className = className;
    row.append(...content);
    list.append(row);
    return row;
  }

  function addOption(className, name, detail, run) {
    const label = document.createElement('span');
    label.textContent = name;
    const small = document.createElement('small');
    small.textContent = detail;
    const node = addRow(className, label, small);
    node.id = `result-${options.length}`;
    node.setAttribute('role', 'option');
    node.addEventListener('click', run);
    options.push({ node, run });
    return node;
  }

  const addPlace = (place) =>
    addOption('place', place.name, [place.kind, place.area].filter(Boolean).join('　'), () => finish(() => markPlace(place)));

  function renderResults() {
    const query = input.value.trim();
    list.replaceChildren();
    options = [];
    if (!query) return closeResults();

    const location = parseLocation(query);
    if (location?.error) {
      addRow('empty', location.error);
      addRow('heading', '在 Google 地圖對地點按右鍵，點選最上方的座標即可複製');
    } else if (location) {
      addOption('place', location.name ?? '在這裡放地標', `${location.lat}, ${location.lng}`, () =>
        finish(() => markPlace(location)));
    } else {
      for (const region of regions.search(query, { villages: settings.villages, limit: 12 })) {
        const detail = region.parent
          ? [region.parent.parent?.name, region.parent.name].filter(Boolean).join(' ')
          : '縣市';
        const node = addOption('', region.name, detail, () => choose(region));
        const color =
          region.level === 'village' ? store.villageColor(region.code) : store.status(region).color;
        if (color) {
          const dot = document.createElement('i');
          dot.style.background = toHex(color);
          node.append(dot);
        }
      }
      const found = searchPlaces(places, query);
      if (found.length) {
        addRow('heading', '加入地標');
        found.forEach(addPlace);
      }
      renderOnline(query);
    }

    list.hidden = false;
    list.scrollTop = 0;
    input.setAttribute('aria-expanded', 'true');
    if (options.length) highlight(0);
  }

  /** 內建資料之外的來源：由使用者點選才連線。 */
  function renderOnline(query) {
    if (query.length < 2) {
      if (!options.length) addRow('empty', '找不到符合的地名');
      return;
    }
    const done = online?.query === query && online.state === 'done';
    addRow('heading', done ? 'OpenStreetMap 的結果' : '找不到想要的地點？');
    if (online?.query !== query) {
      addOption('action', '搜尋 OpenStreetMap', '', () => searchMore(query));
    } else if (online.state === 'loading') {
      addRow('empty', '正在搜尋 OpenStreetMap…');
    } else if (online.state === 'failed') {
      addOption('action', '搜尋失敗，再試一次', '', () => searchMore(query));
    } else if (online.places.length) {
      online.first = options.length;
      online.places.forEach(addPlace);
    } else {
      addRow('empty', 'OpenStreetMap 也沒有符合的地點');
    }
    addOption('action', '到 Google 地圖找', '複製座標後貼回這裡', () => {
      const url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
      window.open(url, '_blank', 'noopener');
    });
  }

  async function searchMore(query) {
    online = { query, state: 'loading', places: [] };
    renderResults();
    try {
      online = { query, state: 'done', places: await searchOnline(query, regions) };
    } catch (error) {
      console.error(error);
      online = { query, state: 'failed', places: [] };
    }
    if (input.value.trim() !== query || list.hidden) return; // 等待期間已改搜尋別的
    renderResults();
    if (online.first) highlight(online.first);
  }

  /** 選定結果：收起清單、離開輸入框後再移動地圖。 */
  function finish(action) {
    closeResults();
    input.blur();
    action();
  }

  function choose(region) {
    input.value = region.name;
    finish(() => {
      setLevel(region.level);
      if (browsing()) {
        browse(region, true);
        return;
      }
      select(region);
      view.flyTo(region);
    });
  }

  // 用 preventDefault 保住輸入框焦點，選取則等 click，捲動清單才不會誤選
  list.addEventListener('pointerdown', (event) => event.preventDefault());
  input.addEventListener('input', renderResults);
  input.addEventListener('focus', () => {
    input.select();
    renderResults();
    loadPlaces(regions).then(
      (loaded) => {
        if (places === loaded) return;
        places = loaded;
        if (!list.hidden) renderResults();
      },
      (error) => console.warn('景點搜尋資料載入失敗', error),
    );
  });
  input.addEventListener('blur', closeResults);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return; // 注音、拼音選字時的 Enter 不算
    if (event.key === 'Escape') return closeResults();
    if (list.hidden || !options.length) return;
    if (event.key === 'ArrowDown') highlight((active + 1) % options.length);
    else if (event.key === 'ArrowUp') highlight((active - 1 + options.length) % options.length);
    else if (event.key === 'Enter') options[active].run();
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
      result = await fromYaml(await file.text(), regions, paintColor());
    } catch (error) {
      toast(error.message, 6000);
      return;
    }
    const { entries, pins, problems } = result;
    if (!entries.length && !pins.length) {
      toast(problems[0] ?? '檔案裡沒有任何足跡。', 6000);
      return;
    }
    const amount = (level) =>
      entries.filter(([code]) => regions.byCode.get(code).level === level).length;
    const parts = [['village', '村里'], ['town', '鄉鎮市區'], ['county', '縣市']]
      .filter(([level]) => amount(level))
      .map(([level, name]) => `${amount(level)} 個${name}`);
    if (pins.length) parts.push(`${pins.length} 個地標`);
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
      if (dialog.returnValue === 'replace') store.replace(entries, pins);
      else if (dialog.returnValue === 'merge') store.merge(entries, pins);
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
    $('clear').disabled = store.isEmpty;
    $('export').disabled = store.isEmpty;
    view.setPins(store.pins);
    if (openPin && !store.pins.some((pin) => pin.id === openPin)) select(null);
    renderCard();
  }

  store.onChange(render);
  $('village-total').textContent = `/ ${regions.villageTotal.toLocaleString()} 村里`;
  setMode(browsing() ? 'browse' : 'paint');
  setLevel(LEVEL_HINTS[settings.level] ? settings.level : 'town');
  setVillages(Boolean(settings.villages));
  view.setBasemap($('basemap').value);
  render();
  window.tw368 = { view, store, regions };
}

start().catch((error) => {
  console.error(error);
  toast('地圖載入失敗，請重新整理頁面；若仍無法顯示，請確認瀏覽器支援 WebGL。', 0);
});
