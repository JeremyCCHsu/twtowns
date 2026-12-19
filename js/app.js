// 介面：把側欄、搜尋、檔案操作接到地圖與紀錄上。

import { highlightContent, loadHighlights } from './highlights.js';
import { createMap } from './map.js';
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
    view.showHighlight(highlight, highlightContent(town, highlight), {
      zoomTo: zoom ? town : null,
      onClose: () => select(null),
    });
  }

  // ---- 選取的地區 ----

  function select(region) {
    view.hideHighlight();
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
    matches = regions.search(input.value, { villages: settings.villages });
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
        const color =
          region.level === 'village' ? store.villageColor(region.code) : store.status(region).color;
        if (color) {
          const dot = document.createElement('i');
          dot.style.background = toHex(color);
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
    if (browsing()) {
      browse(region, true);
      return;
    }
    select(region);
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
      result = await fromYaml(await file.text(), regions, paintColor());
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
