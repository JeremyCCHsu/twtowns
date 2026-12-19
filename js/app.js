// 介面：把側欄、搜尋、檔案操作接到地圖與紀錄上。

import {
  emptyContent, findHighlight, highlightContent, loadHighlights, pinContent,
} from './highlights.js';
import { createMap } from './map.js';
import { loadPlaces, parseLocation, searchOnline, searchPlaces } from './places.js';
import { loadRegions } from './regions.js';
import { drawShareImage } from './share-image.js';
import { readShared, shareTitle, shareUrl } from './share.js';
import { COLORS, createStore, parseColor, toHex } from './store.js';
import { fromYaml, toYaml } from './yaml-io.js';

const $ = (id) => document.getElementById(id);

// ---- 偏好設定（模式、顏色、行政等級、圖層） ----

const SETTINGS_KEY = 'tw368.settings';
const settings = {
  mode: 'paint',
  palette: COLORS.map((c) => c.id), // 每一格是預設色的 id 或自訂的色碼
  slot: 0, // 目前選用的是第幾格
  villages: false,
  level: 'town',
  basemap: 'none',
  pins: true,
  peaks: false,
  freeway: false,
  hsr: false,
  tra: false,
  afr: false,
  version: 2,
};
try {
  const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
  if (!saved.palette && (saved.customPicked || saved.color === 'custom') && parseColor(saved.customColor)) {
    // 舊版只有一格自訂顏色，接在預設色後面
    saved.palette = [...settings.palette, saved.customColor];
    if (saved.color === 'custom') saved.slot = settings.palette.length;
  }
  if (!saved.version) {
    // 舊版會把當時的預設值一併存下，圖層改用新的預設（只有地標開啟）
    for (const key of ['villages', 'peaks', 'freeway', 'hsr', 'tra', 'afr']) delete saved[key];
  }
  if (saved.basemap === 'EMAP') saved.basemap = 'EMAPX99'; // 已移除含文字的版本
  Object.assign(settings, saved, { version: settings.version });
} catch { /* 設定損毀時使用預設值 */ }
settings.palette = (Array.isArray(settings.palette) ? settings.palette : []).map(parseColor).filter(Boolean);
if (settings.palette.length < COLORS.length) settings.palette = COLORS.map((c) => c.id);
if (!settings.palette[settings.slot]) settings.slot = 0;

/** 目前用來上色的顏色。 */
const paintColor = () => settings.palette[settings.slot];

const browsing = () => settings.mode === 'browse';

/** 網址帶有分享內容時為 { name, level, entries, pins }，整個頁面只供檢視。 */
let shared = null;
const IMPORT_KEY = 'tw368.import'; // 從分享頁按「匯入」時，帶回自己的地圖用

function saveSetting(key, value) {
  settings[key] = value;
  if (shared) return; // 看別人的地圖時不改動自己的偏好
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
const BROWSE_HINT = '點一下看代表景點，再點一次上色或取消';
const SHARED_HINT = '點一下看代表景點';

async function start() {
  let brokenLink = false;
  try {
    shared = await readShared();
  } catch (error) {
    console.error(error);
    brokenLink = true;
  }
  if (shared) {
    Object.assign(settings, {
      mode: 'browse',
      level: shared.level,
      villages: shared.level === 'village',
      pins: true,
    });
  }

  const regions = await loadRegions();
  const store = createStore(regions, shared);
  let selected = null;
  let expanded = null; // 選取的鄉鎮市區夠大時，會展開成可逐里點選
  let villagesShown = false;
  let openPin = null; // 卡片開著的地標 id

  const view = await createMap(regions, {
    onPick(region) {
      if (browsing()) pickInBrowse(region);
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
    if (browsing()) $('hint').textContent = shared ? SHARED_HINT : BROWSE_HINT;
    else if (settings.level === 'town' && !settings.villages) $('hint').textContent = TOWN_ONLY_HINT;
    else $('hint').textContent = LEVEL_HINTS[expanded ? 'village' : settings.level];
  }

  /** 在瀏覽模式點地圖：第一次看景點，之後每點一次就切換上色與取消。 */
  function pickInBrowse(region) {
    if (region !== selected) {
      browse(region);
      return;
    }
    if (shared) return;
    const { count, total } = store.status(region);
    if (region.level === 'town' && count > 0 && count < total) {
      // 不覆蓋也不清掉逐里的紀錄；觸控裝置沒有快捷鍵可用
      const how = matchMedia('(hover: hover)').matches
        ? '按 A 整區上色、按 D 清除' : '要整區上色或清除，請切到「上色」';
      toast(`${region.name}只走過部分村里。${how}。`);
      return;
    }
    const painted = isPainted(region);
    store.set(region, painted ? null : paintColor());
    toast(`${region.name}已${painted ? '取消上色' : '上色'}`, 1500);
  }

  /** 標出代表景點並顯示簡介；不改動紀錄。沒有資料的村里改為邀請使用者推薦。 */
  async function browse(region, zoom = false) {
    select(region);
    let found;
    try {
      found = await findHighlight(region, regions);
    } catch (error) {
      console.error(error);
      if (selected === region) select(null); // 讓下一次點選重新載入，而不是上色
      toast('景點資料載入失敗，請檢查網路後再試一次。', 6000);
      return;
    }
    if (selected !== region || !browsing()) return; // 等待期間已改選別處
    const options = { region: zoom ? region : null, onClose: () => select(null) };
    if (found) {
      view.showPopup(found.highlight, highlightContent(found.at, found.highlight), options);
    } else {
      const [lng, lat] = region.label;
      view.showPopup({ lng, lat }, emptyContent(region), { ...options, marker: false });
    }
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
    // 瀏覽模式改由地圖上的簡介卡呈現
    $('card').hidden = !selected || browsing();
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
    const content = pinContent(pin, regions.townAt(pin.lng, pin.lat), shared ? undefined : {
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

  const MAX_COLORS = 12;
  const HOLD_MS = 450;
  /** 按加號時依序提供的起始顏色。 */
  const SUGGESTIONS = ['#8a6cb9', '#e0719b', '#2aa79b', '#e5823a', '#7a5c48', '#5d6b73', '#9bbf3b', '#233f8f'];

  function renderPalette() {
    $('swatches').replaceChildren(
      ...settings.palette.map(renderSwatch),
      ...(settings.palette.length < MAX_COLORS ? [addButton()] : []),
    );
  }

  function selectSlot(index) {
    saveSetting('slot', index);
    renderPalette();
  }

  /** 一格顏色：點選使用；連點兩下（觸控為長按）打開選色器。 */
  function renderSwatch(color, index) {
    const name = COLORS.find((c) => c.id === color)?.name ?? toHex(color);
    const selected = index === settings.slot;
    const touch = matchMedia('(hover: none)').matches;
    const label = document.createElement('label');
    label.className = 'swatch';
    label.title = `${name}（${touch ? '長按' : '連點兩下'}換色）`;
    label.style.setProperty('--swatch', toHex(color));

    const radio = document.createElement('input');
    Object.assign(radio, { type: 'radio', name: 'color', value: index, checked: selected });
    radio.setAttribute('aria-label', label.title);
    radio.addEventListener('change', () => {
      saveSetting('slot', index);
      // 不重繪整列，否則連點的第二下會落在新元素上
      for (const button of $('swatches').querySelectorAll('button.remove')) button.remove();
      if (index >= COLORS.length) label.append(removeButton(index));
    });
    radio.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') openPicker();
    });

    const picker = document.createElement('input');
    Object.assign(picker, { type: 'color', value: toHex(color), tabIndex: -1 });
    picker.setAttribute('aria-label', `更換顏色 ${name}`);
    picker.addEventListener('input', () => {
      saveSetting('palette', settings.palette.with(index, picker.value));
      label.style.setProperty('--swatch', picker.value);
    });
    picker.addEventListener('click', (event) => event.stopPropagation());
    function openPicker() {
      radio.click();
      picker.click();
    }

    label.addEventListener('dblclick', (event) => {
      event.preventDefault();
      openPicker();
    });

    // 長按：瀏覽器只允許在放開手指時打開選色器，所以按夠久先放大提示可以放手
    let timer;
    let held = false;
    const cancel = () => {
      clearTimeout(timer);
      held = false;
      label.classList.remove('held');
    };
    label.addEventListener('touchstart', () => {
      cancel();
      timer = setTimeout(() => {
        held = true;
        label.classList.add('held');
      }, HOLD_MS);
    }, { passive: true });
    label.addEventListener('touchmove', cancel, { passive: true });
    label.addEventListener('touchcancel', cancel);
    label.addEventListener('touchend', (event) => {
      const open = held;
      cancel();
      if (!open) return;
      event.preventDefault(); // 不再觸發一般的點選
      openPicker();
    });
    label.addEventListener('contextmenu', (event) => {
      if (touch) event.preventDefault();
    });

    label.append(radio, document.createElement('i'), picker);
    if (selected && index >= COLORS.length) label.append(removeButton(index));
    return label;
  }

  /** 後來新增的顏色可以移除；已經塗過的地方不受影響。 */
  function removeButton(index) {
    const button = document.createElement('button');
    Object.assign(button, { type: 'button', className: 'remove', textContent: '×', title: '移除這個顏色' });
    button.setAttribute('aria-label', '移除這個顏色');
    button.addEventListener('click', (event) => {
      event.preventDefault();
      saveSetting('palette', settings.palette.toSpliced(index, 1));
      selectSlot(0);
    });
    button.addEventListener('dblclick', (event) => event.stopPropagation());
    return button;
  }

  function addButton() {
    const button = document.createElement('button');
    Object.assign(button, { type: 'button', id: 'add-color', title: '新增顏色' });
    button.setAttribute('aria-label', '新增顏色');
    button.append(Object.assign(document.createElement('span'), { textContent: '+' }));
    button.addEventListener('click', () => {
      const used = new Set(settings.palette);
      const color = SUGGESTIONS.find((c) => !used.has(c)) ?? SUGGESTIONS[0];
      saveSetting('palette', [...settings.palette, color]);
      selectSlot(settings.palette.length - 1);
      $('swatches').querySelectorAll('input[type="color"]')[settings.slot].click();
    });
    return button;
  }
  renderPalette();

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

    const location = shared ? null : parseLocation(query); // 看別人的地圖時不能加地標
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
      const found = shared ? [] : searchPlaces(places, query);
      if (found.length) {
        addRow('heading', '加入地標');
        found.forEach(addPlace);
      }
      if (!shared) renderOnline(query);
      else if (!options.length) addRow('empty', '找不到符合的地名');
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

  // ---- 快捷鍵 ----

  /** 對選取的地區動作；沒有選取時，對滑鼠所指的地區動作。 */
  function shortcutTarget() {
    if (openPin) return null; // 開著地標卡片時，避免誤改底下的地區
    return selected ?? view.hoveredRegion();
  }

  function paintShortcut(color) {
    const region = shortcutTarget();
    if (!region) {
      toast('先點選一個地區，或把滑鼠移到地區上。', 2000);
      return;
    }
    if (store.set(region, color)) toast(`${region.name}已${color ? '上色' : '清除'}`, 1500);
  }

  const SHORTCUTS = {
    a: () => paintShortcut(paintColor()),
    d: () => paintShortcut(null),
    f: () => input.focus(),
  };

  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.isComposing) return;
    if (document.querySelector('dialog[open]')) return;
    if (shared && event.code !== 'KeyF') return;
    if (event.target.matches('input[type="text"], input[type="search"], textarea, select')) return;
    // 使用注音等輸入法時 key 不是英文字母，改看實體按鍵
    const key = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() : event.code.replace('Key', '').toLowerCase();
    if (!Object.hasOwn(SHORTCUTS, key)) return;
    event.preventDefault();
    SHORTCUTS[key]();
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
    confirmImport(`「${file.name}」`, result);
  });

  /** 說明內容，並讓使用者選擇取代或合併。 */
  function confirmImport(source, { entries, pins, problems = [] }) {
    if (!entries.length && !pins.length) {
      toast(problems[0] ?? '裡面沒有任何足跡。', 6000);
      return;
    }
    // 縣市 5 碼、鄉鎮市區 8 碼、村里 11 碼
    const amount = (digits) => entries.filter(([code]) => code.length === digits).length;
    const parts = [[11, '村里'], [8, '鄉鎮市區'], [5, '縣市']]
      .filter(([digits]) => amount(digits))
      .map(([digits, name]) => `${amount(digits)} 個${name}`);
    if (pins.length) parts.push(`${pins.length} 個地標`);
    $('import-summary').textContent = `${source}裡有 ${parts.join('、')}。`;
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
  }

  $('clear').addEventListener('click', () => {
    store.replace([]);
    toast('已全部清除，按「復原」可還原。');
  });

  // ---- 分享 ----

  let shareLink = null; // 目前選項對應的連結（Promise）
  let shareImage = null; // 目前預覽的圖片
  let imageTimer;

  const shareFailed = (error) => {
    console.error(error);
    toast('無法產生分享內容，請更新瀏覽器後再試一次。', 6000);
  };

  /** 選項一改就換掉連結；複製與傳送都等這個結果，不會送出舊的選項（例如已取消的地標）。 */
  function updateShareLink() {
    const link = shareUrl({
      entries: store.entries(),
      pins: $('share-pins').checked ? store.pins : [],
      level: settings.level,
      name: $('share-name').value.trim(),
    });
    shareLink = link;
    $('share-url').value = '';
    link.then((url) => {
      if (link !== shareLink) return;
      $('share-url').value = url;
      $('share-long').hidden = url.length < 4000;
    }, shareFailed);
  }

  /** 圖片畫起來比較久，等輸入停下來再畫。 */
  function updateShareImage(delay = 0) {
    clearTimeout(imageTimer);
    shareImage = null;
    $('share-image').disabled = true;
    const timer = setTimeout(async () => {
      try {
        const title = shareTitle($('share-name').value.trim());
        const image = await drawShareImage({ regions, store, level: settings.level, title });
        if (timer !== imageTimer) return; // 畫的期間又改了名字
        shareImage = image;
        $('share-image').disabled = false;
        URL.revokeObjectURL($('share-preview').src);
        $('share-preview').src = URL.createObjectURL(image);
      } catch (error) {
        shareFailed(error);
      }
    }, delay);
    imageTimer = timer;
  }

  $('share').addEventListener('click', () => {
    $('share-pins').checked = false; // 地標可能包含住家等私人位置，每次都要主動勾選
    $('share-pins-row').hidden = !store.pins.length;
    $('share-pins-label').textContent = `連結包含我的地標（${store.pins.length} 個）`;
    $('share-name').value = settings.shareName ?? '';
    $('share-native').hidden = !navigator.share;
    $('share-dialog').showModal();
    updateShareLink();
    updateShareImage();
  });
  $('share-name').addEventListener('input', () => {
    saveSetting('shareName', $('share-name').value.trim());
    updateShareLink();
    updateShareImage(350);
  });
  $('share-pins').addEventListener('change', updateShareLink);
  $('share-url').addEventListener('focus', () => $('share-url').select());

  $('share-copy').addEventListener('click', async () => {
    await shareLink;
    try {
      await navigator.clipboard.writeText($('share-url').value);
    } catch {
      $('share-url').select();
      document.execCommand('copy'); // 非 HTTPS 時沒有 clipboard 可用
    }
    $('share-copy').textContent = '已複製';
    setTimeout(() => { $('share-copy').textContent = '複製連結'; }, 1800);
  });

  const ignoreCancel = (error) => {
    if (error.name !== 'AbortError') console.error(error);
  };
  $('share-native').addEventListener('click', async () => {
    const url = await shareLink;
    navigator.share({ title: shareTitle(settings.shareName), url }).catch(ignoreCancel);
  });
  $('share-image').addEventListener('click', () => {
    if (!shareImage) return;
    const file = new File([shareImage], 'taiwan-368.png', { type: 'image/png' });
    // 手機走系統的分享選單，才能存到相簿或直接傳給朋友
    if (matchMedia('(hover: none)').matches && navigator.canShare?.({ files: [file] })) {
      navigator.share({ files: [file] }).catch(ignoreCancel);
      return;
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  });

  /** 檢視別人的足跡：說明來源，並提供回到自己地圖或匯入的方式。 */
  function setUpShared() {
    document.body.classList.add('shared');
    $('shared').hidden = false;
    $('shared-title').textContent = shared.name ? shareTitle(shared.name) : '朋友分享的臺灣足跡';
    document.title = $('shared-title').textContent;
    const mine = localStorage.getItem('tw368.visited') ?? '{}';
    $('shared-exit').textContent = mine === '{}' ? '開始記錄我的足跡' : '回到我的地圖';
    const leave = () => {
      history.replaceState(null, '', location.pathname);
      location.reload();
    };
    $('shared-exit').addEventListener('click', leave);
    $('shared-import').addEventListener('click', () => {
      sessionStorage.setItem(
        IMPORT_KEY,
        JSON.stringify({ entries: store.entries(), pins: store.pins }),
      );
      leave();
    });
  }

  /** 從分享頁按了「匯入」回到自己的地圖後，接著詢問取代或合併。 */
  function finishSharedImport() {
    const pending = sessionStorage.getItem(IMPORT_KEY);
    sessionStorage.removeItem(IMPORT_KEY);
    if (pending) confirmImport('分享的足跡', JSON.parse(pending));
  }

  // 頁面開著時貼上分享連結，只有 # 後面改變，不會自動重新載入
  addEventListener('hashchange', () => location.reload());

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
    $('share').disabled = !store.entries().length;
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
  if (shared) setUpShared();
  else finishSharedImport();
  if (brokenLink) toast('分享連結不完整或已損毀，這裡顯示的是你自己的地圖。', 8000);
  window.tw368 = { view, store, regions };
}

start().catch((error) => {
  console.error(error);
  toast('地圖載入失敗，請重新整理頁面；若仍無法顯示，請確認瀏覽器支援 WebGL。', 0);
});
