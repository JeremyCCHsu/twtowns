// 地圖：底圖、行政區、鐵路、山頭等圖層，以及點擊與滑鼠移動。

import * as maplibregl from '../vendor/maplibre-gl/maplibre-gl.mjs';
import { toHex } from './store.js';

const HOME = [[119.2, 21.85], [122.1, 25.35]];
const FONT = ['PingFang TC', 'Noto Sans TC', 'Microsoft JhengHei'];
const INK = '#17303a';
const HALO = 'rgba(255, 255, 255, 0.9)';

const NLSC = (layer) =>
  `https://wmts.nlsc.gov.tw/wmts/${layer}/default/GoogleMapsCompatible/{z}/{y}/{x}`;

/** 勾選項目 → 地圖圖層 */
const OVERLAYS = {
  peaks: ['peaks'],
  freeway: ['freeway-casing', 'freeway-line', 'freeway-shields', 'interchanges', 'interchange-labels'],
  hsr: ['hsr-casing', 'hsr-line', 'hsr-stations', 'hsr-labels'],
  tra: ['tra-line', 'tra-dash', 'tra-stations', 'tra-labels'],
  afr: ['afr-line', 'afr-stations', 'afr-labels'],
  pins: ['pins'],
};

/** 行政等級 → 地圖圖層。鄉鎮市區層級展開某一區時，另外疊上該區的村里。 */
const VILLAGE_LAYERS = ['village-fill', 'village-line', 'village-labels'];
const LEVEL_LAYERS = {
  county: ['county-fill', 'county-labels'],
  town: ['town-fill', 'town-line', 'town-labels', 'county-names-far'],
  village: [...VILLAGE_LAYERS, 'town-line', 'town-labels', 'county-names-far'],
};
/** 水庫與湖泊只畫在素面地圖上，其他底圖本身就有。 */
const WATER_LAYERS = ['water', 'water-labels'];
const ALL_LEVEL_LAYERS = [...new Set(Object.values(LEVEL_LAYERS).flat())];

const zoomed = (...stops) => ['interpolate', ['linear'], ['zoom'], ...stops];
const system = (id) => ['==', ['get', 'system'], id];

const BORDERS = {
  'town-line': {
    normal: { color: '#a9b9bf', width: zoomed(6, 0.4, 9, 0.9, 13, 1.6) },
    heavy: { color: '#58717b', width: zoomed(6, 0.5, 9, 1.3, 12, 2.2, 15, 3.4) },
  },
  'county-line': {
    normal: { color: '#7b929b', width: zoomed(6, 0.9, 9, 1.8, 13, 3) },
    heavy: { color: '#2f4853', width: zoomed(6, 1, 9, 2.2, 12, 3.4, 15, 5) },
  },
};

const EMPTY = { type: 'FeatureCollection', features: [] };

const labelPoints = (list, extra = () => ({})) => ({
  type: 'FeatureCollection',
  features: list.map((region) => ({
    type: 'Feature',
    properties: {
      code: region.code,
      name: region.name,
      size: (region.bounds[2] - region.bounds[0]) * (region.bounds[3] - region.bounds[1]),
      ...extra(region),
    },
    geometry: { type: 'Point', coordinates: region.label },
  })),
});

function triangle(color, size) {
  const scale = 2;
  const canvas = new OffscreenCanvas(size * scale, size * scale);
  const context = canvas.getContext('2d');
  context.scale(scale, scale);
  context.lineJoin = 'round';
  context.beginPath();
  context.moveTo(size / 2, 2);
  context.lineTo(size - 2, size - 2.5);
  context.lineTo(2, size - 2.5);
  context.closePath();
  context.strokeStyle = '#fff';
  context.lineWidth = 3;
  context.stroke();
  context.fillStyle = color;
  context.fill();
  return context.getImageData(0, 0, size * scale, size * scale);
}

/** 使用者的地標。 */
function pinIcon(width, height) {
  const scale = 2;
  const canvas = new OffscreenCanvas(width * scale, height * scale);
  const context = canvas.getContext('2d');
  context.scale(scale, scale);
  const radius = width / 2 - 1.5;
  const center = width / 2;
  context.beginPath();
  context.arc(center, radius + 1.5, radius, Math.PI * 0.85, Math.PI * 0.15);
  context.lineTo(center, height - 1.5);
  context.closePath();
  context.fillStyle = '#b0306a';
  context.fill();
  context.strokeStyle = '#fff';
  context.lineWidth = 1.5;
  context.stroke();
  context.beginPath();
  context.arc(center, radius + 1.5, radius * 0.4, 0, 2 * Math.PI);
  context.fillStyle = '#fff';
  context.fill();
  return context.getImageData(0, 0, width * scale, height * scale);
}

/** 國道標誌的梅花外框，號碼由文字圖層疊上。 */
function plumBlossom(size) {
  const scale = 2;
  const canvas = new OffscreenCanvas(size * scale, size * scale);
  const context = canvas.getContext('2d');
  context.scale(scale, scale);
  const petals = (color, distance, radius) => {
    context.fillStyle = color;
    context.beginPath();
    for (let i = 0; i < 5; i += 1) {
      const angle = (i * 2 * Math.PI) / 5 - Math.PI / 2;
      const x = size / 2 + Math.cos(angle) * distance;
      const y = size / 2 + Math.sin(angle) * distance;
      context.moveTo(x, y);
      context.arc(x, y, radius, 0, 2 * Math.PI);
    }
    context.fill();
  };
  petals('#1f7a43', size * 0.25, size * 0.25);
  petals('#fff', size * 0.22, size * 0.19);
  context.beginPath();
  context.arc(size / 2, size / 2, size * 0.2, 0, 2 * Math.PI);
  context.fill();
  return context.getImageData(0, 0, size * scale, size * scale);
}

function buildStyle(regions) {
  const label = (id, source, options) => ({
    id,
    type: 'symbol',
    source,
    ...options,
    layout: { 'text-font': FONT, 'text-padding': 3, ...options.layout },
    paint: { 'text-color': INK, 'text-halo-color': HALO, 'text-halo-width': 1.4, ...options.paint },
  });
  const line = (id, source, options) => ({
    id,
    type: 'line',
    source,
    ...options,
    layout: { 'line-join': 'round', ...options.layout },
  });
  const stations = (id, color, minzoom, radius) => ({
    id: `${id}-stations`,
    type: 'circle',
    source: 'stations',
    filter: system(id),
    minzoom,
    paint: {
      'circle-radius': radius,
      'circle-color': '#fff',
      'circle-stroke-color': color,
      'circle-stroke-width': zoomed(8, 1.2, 12, 2.2),
    },
  });
  const stationLabels = (id, color, minzoom, size, suffix) =>
    label(`${id}-labels`, 'stations', {
      filter: system(id),
      minzoom,
      layout: {
        'text-field': suffix ? ['concat', suffix, ['get', 'name']] : ['get', 'name'],
        'text-size': size,
        'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
        'text-radial-offset': 0.7,
        'text-justify': 'auto',
      },
      paint: { 'text-color': color },
    });

  const fillOpacity = ['coalesce', ['feature-state', 'opacity'], 0];
  const fill = (level) => ({
    id: `${level}-fill`,
    type: 'fill',
    source: level,
    paint: {
      'fill-color': ['to-color', ['feature-state', 'color'], '#ffffff'],
      'fill-opacity': fillOpacity,
    },
  });

  return {
    version: 8,
    sources: {
      town: { type: 'geojson', data: regions.geojson.town, promoteId: 'code', tolerance: 0.2 },
      county: { type: 'geojson', data: regions.geojson.county, promoteId: 'code', tolerance: 0.2 },
      village: { type: 'geojson', data: EMPTY, promoteId: 'code', tolerance: 0.2 },
      'town-points': { type: 'geojson', data: EMPTY },
      'village-points': { type: 'geojson', data: EMPTY },
      pins: { type: 'geojson', data: EMPTY },
      water: { type: 'geojson', data: 'data/water.json', tolerance: 0.2 },
      freeways: { type: 'geojson', data: 'data/freeway-lines.json' },
      interchanges: { type: 'geojson', data: 'data/interchanges.json' },
      'county-points': { type: 'geojson', data: EMPTY },
      rail: { type: 'geojson', data: 'data/rail-lines.json' },
      stations: { type: 'geojson', data: 'data/rail-stations.json' },
      peaks: { type: 'geojson', data: 'data/peaks.json' },
    },
    layers: [
      { id: 'sea', type: 'background', paint: { 'background-color': '#cfe0e6' } },
      { id: 'land', type: 'fill', source: 'county', paint: { 'fill-color': '#f7f8f5' } },
      fill('town'),
      fill('county'),
      fill('village'),
      {
        id: 'water',
        type: 'fill',
        source: 'water',
        paint: { 'fill-color': '#a5cbdb', 'fill-outline-color': '#6fa3b8' },
      },
      line('village-line', 'village', {
        paint: { 'line-color': '#b4c2c7', 'line-width': zoomed(9, 0.4, 12, 0.8, 15, 1.4) },
      }),
      line('town-line', 'town', {}), // 顏色與粗細見 BORDERS
      line('county-line', 'county', {}),

      line('freeway-casing', 'freeways', {
        paint: { 'line-color': '#7d5c0c', 'line-width': zoomed(6, 2, 9, 4, 13, 7.5) },
      }),
      line('freeway-line', 'freeways', {
        paint: { 'line-color': '#f7cf3d', 'line-width': zoomed(6, 1, 9, 2.6, 13, 5.5) },
      }),

      // 臺鐵：地形圖慣用的黑白相間
      line('tra-line', 'rail', {
        filter: system('tra'),
        paint: { 'line-color': '#39464c', 'line-width': zoomed(6, 1.2, 9, 2.6, 13, 4.5) },
      }),
      line('tra-dash', 'rail', {
        filter: system('tra'),
        minzoom: 8,
        paint: {
          'line-color': '#fff',
          'line-width': zoomed(8, 0.9, 9, 1.3, 13, 2.7),
          'line-dasharray': [4, 4],
        },
      }),
      line('afr-line', 'rail', {
        filter: system('afr'),
        paint: {
          'line-color': '#8a3b2a',
          'line-width': zoomed(6, 0.8, 9, 1.6, 13, 3),
          'line-dasharray': [3, 1.2],
        },
      }),
      line('hsr-casing', 'rail', {
        filter: system('hsr'),
        paint: { 'line-color': '#fff', 'line-width': zoomed(6, 2.6, 9, 4.6, 13, 7) },
      }),
      line('hsr-line', 'rail', {
        filter: system('hsr'),
        paint: { 'line-color': '#e0641c', 'line-width': zoomed(6, 1.4, 9, 2.6, 13, 4.2) },
      }),

      {
        id: 'interchanges',
        type: 'circle',
        source: 'interchanges',
        paint: {
          'circle-radius': zoomed(6, 1.6, 9, 3.2, 13, 6),
          'circle-color': '#f7cf3d',
          'circle-stroke-color': '#4f3a06',
          'circle-stroke-width': zoomed(6, 0.8, 9, 1.4, 13, 2.2),
        },
      },
      stations('afr', '#8a3b2a', 10, zoomed(10, 2, 13, 4)),
      stations('tra', '#39464c', 8.5, zoomed(8.5, 1.6, 10, 2.6, 13, 5)),
      stations('hsr', '#e0641c', 6, zoomed(6, 2.4, 9, 4.2, 13, 7)),

      // 以下愈後面的文字愈優先保留
      {
        id: 'peaks',
        type: 'symbol',
        source: 'peaks',
        // 縮小時只顯示附近沒有更高山的主要山頭，放大後逐漸全部出現
        filter: [
          '>=', ['get', 'rank'],
          ['step', ['zoom'], 40, 7, 20, 8, 12, 9, 5, 10, 2.5, 11, 1, 12, 0],
        ],
        layout: {
          'symbol-sort-key': ['-', ['case', ['has', 'baiyue'], -500, 0], ['get', 'rank']],
          'icon-image': ['case', ['has', 'baiyue'], 'peak-major', 'peak-minor'],
          'icon-size': zoomed(6, 0.75, 11, 1),
          'icon-padding': 1,
          'text-field': [
            'step', ['zoom'],
            ['get', 'name'],
            10, ['case', ['has', 'ele'],
              ['concat', ['get', 'name'], '\n', ['to-string', ['get', 'ele']], ' m'],
              ['get', 'name']],
          ],
          'text-font': FONT,
          'text-size': zoomed(7, 10.5, 12, 13),
          'text-variable-anchor': ['top', 'left', 'right', 'bottom'],
          'text-radial-offset': 0.75,
          'text-justify': 'auto',
          'text-optional': true,
        },
        paint: { 'text-color': '#22573b', 'text-halo-color': HALO, 'text-halo-width': 1.3 },
      },
      label('water-labels', 'water', {
        // 大的先出現，放大後逐漸顯示小的湖泊
        filter: [
          'all', ['!=', ['get', 'name'], ''],
          ['>=', ['get', 'ha'], ['step', ['zoom'], 9999, 8, 600, 9, 100, 10, 20, 11, 4, 12, 0]],
        ],
        layout: {
          'text-field': ['get', 'name'],
          'text-size': zoomed(8, 10.5, 13, 13),
          'symbol-sort-key': ['-', 0, ['get', 'ha']],
        },
        paint: { 'text-color': '#24627c' },
      }),
      label('village-labels', 'village-points', {
        minzoom: 11.5,
        layout: {
          'text-field': ['get', 'name'],
          'text-size': zoomed(11, 11, 15, 14),
          'symbol-sort-key': ['-', 0, ['get', 'size']],
        },
        paint: { 'text-color': '#3d555f' },
      }),
      label('interchange-labels', 'interchanges', {
        minzoom: 10,
        layout: {
          'text-field': ['get', 'name'],
          'text-size': zoomed(10, 11, 13, 13.5),
          'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
          'text-radial-offset': 0.7,
          'text-justify': 'auto',
        },
        paint: { 'text-color': '#5e4508' },
      }),
      stationLabels('afr', '#7a3222', 10.5, 12),
      stationLabels('tra', '#39464c', 9.5, zoomed(9.5, 11, 13, 14)),
      label('town-labels', 'town-points', {
        minzoom: 8.4,
        layout: {
          'text-field': ['format',
            ['get', 'name'], {},
            ['case', ['has', 'progress'], ['concat', '\n', ['get', 'progress']], ''],
            { 'font-scale': 0.8 }],
          'text-size': zoomed(8, 11, 12, 17),
          'symbol-sort-key': ['-', 0, ['get', 'size']],
        },
      }),
      label('county-names-far', 'county-points', {
        maxzoom: 8.4,
        layout: { 'text-field': ['get', 'name'], 'text-size': zoomed(6, 11, 8, 14) },
      }),
      label('county-labels', 'county-points', {
        layout: {
          'text-field': ['format',
            ['get', 'name'], {},
            ['concat', '\n', ['get', 'progress']], { 'font-scale': 0.8 }],
          'text-size': zoomed(6, 11, 8, 15, 11, 20),
        },
      }),
      {
        id: 'freeway-shields',
        type: 'symbol',
        source: 'freeways',
        layout: {
          'symbol-placement': 'line',
          'symbol-spacing': 260,
          'icon-image': 'plum',
          'icon-rotation-alignment': 'viewport',
          'text-rotation-alignment': 'viewport',
          'text-field': ['slice', ['get', 'name'], 1],
          'text-font': FONT,
          'text-size': 10.5,
        },
        paint: { 'text-color': '#17303a' },
      },
      stationLabels('hsr', '#b84a0c', 7.5, zoomed(7.5, 11, 13, 15), '高鐵'),
      label('pins', 'pins', {
        layout: {
          'icon-image': 'pin',
          'icon-anchor': 'bottom',
          'icon-allow-overlap': true,
          'text-field': ['get', 'name'],
          'text-size': zoomed(7, 11, 13, 14),
          'text-anchor': 'top',
          'text-offset': [0, 0.15],
          'text-optional': true,
        },
        paint: { 'text-color': '#7a1f4b' },
      }),
    ],
  };
}

export async function createMap(regions, { onPick, onPickPin, onHover, onMoveEnd }) {
  const desktop = matchMedia('(min-width: 761px)');
  /** 避開側欄、搜尋列；withCard 時也避開底部的地區卡片。 */
  const padding = (withCard) =>
    desktop.matches
      ? { top: withCard ? 72 : 24, bottom: withCard ? 110 : 24, left: 320, right: 60 }
      : { top: 72, bottom: withCard ? 240 : 130, left: 12, right: 12 };

  const map = new maplibregl.Map({
    container: 'map',
    style: buildStyle(regions),
    bounds: HOME,
    fitBoundsOptions: { padding: padding() },
    minZoom: 5,
    maxZoom: 18,
    maxBounds: [[110, 8], [130, 30]],
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    doubleClickZoom: false, // 連續點選用來上色，不縮放
    attributionControl: false,
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(
    new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true } }),
    'top-right',
  );
  map.addControl(new maplibregl.ScaleControl(), 'bottom-right');

  map.addImage('peak-major', triangle('#1f5a3b', 15), { pixelRatio: 2 });
  map.addImage('pin', pinIcon(22, 30), { pixelRatio: 2 });
  map.addImage('plum', plumBlossom(24), { pixelRatio: 2 });
  map.addImage('peak-minor', triangle('#6b9a7c', 12), { pixelRatio: 2 });
  await map.once('load');

  let level = 'town';
  let expanded = null; // 鄉鎮市區層級中，正在顯示村里的那一區
  let villageProgress = true;
  let basemap = 'none';
  let pointer = null; // 滑鼠在地圖上的位置
  let openPopup = null; // 目前開啟的景點簡介或地標卡片

  function regionAt(point) {
    const layers = expanded ? ['village-fill', 'town-fill'] : [`${level}-fill`];
    return map.queryRenderedFeatures(point, { layers })[0]?.id; // 最上層的在前
  }

  const pinAt = ({ x, y }) =>
    map.queryRenderedFeatures([[x - 5, y - 5], [x + 5, y + 5]], { layers: ['pins'] })[0];

  map.on('click', (event) => {
    const pin = pinAt(event.point);
    if (pin) {
      onPickPin(pin.properties.id);
      return;
    }
    const code = regionAt(event.point);
    if (code) onPick(regions.byCode.get(code));
  });

  map.on('moveend', onMoveEnd);

  if (matchMedia('(hover: hover)').matches) {
    const spots = ['peaks', 'hsr-stations', 'tra-stations', 'afr-stations', 'interchanges'];
    const describe = (point) => {
      const { x, y } = point;
      const pin = pinAt(point);
      if (pin) return pin.properties.name;
      const [spot] = map.queryRenderedFeatures([[x - 4, y - 4], [x + 4, y + 4]], { layers: spots });
      if (spot?.layer.id === 'peaks') {
        const { name, ele, baiyue } = spot.properties;
        return [name, ele && `${ele} m`, baiyue && '百岳'].filter(Boolean).join('　');
      }
      if (spot?.layer.id === 'interchanges') {
        return `${spot.properties.name}（${spot.properties.exits}）`;
      }
      if (spot) {
        const prefix = { hsr: '高鐵', tra: '臺鐵', afr: '林鐵' }[spot.properties.system];
        return `${prefix}${spot.properties.name}站`;
      }
      const names = [];
      for (let r = regions.byCode.get(regionAt(point)); r; r = r.parent) names.unshift(r.name);
      return names.join(' ');
    };
    map.on('mousemove', (event) => {
      pointer = event.point;
      onHover(describe(event.point), event.point);
    });
    map.on('mouseout', () => {
      pointer = null;
      onHover(null);
    });
    map.on('movestart', () => onHover(null));
  }

  const show = (ids, visible) =>
    ids.forEach((id) => map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none'));

  /** 有底圖時降低填色濃度，讓底圖透出來。 */
  const opacity = (strength) => (basemap === 'none' ? 0.88 : 0.55) * strength;

  /** 村里有七千多個，只更新有變動的地區。 */
  const applied = new Map();
  function setFill(region, color, strength) {
    const state = { color: color ? toHex(color) : null, opacity: color ? opacity(strength) : 0 };
    const signature = `${state.color}${state.opacity}`;
    if (applied.get(region.code) === signature) return;
    if (!applied.has(region.code) && !color) return;
    applied.set(region.code, signature);
    map.setFeatureState({ source: region.level, id: region.code }, state);
  }

  function paint(store) {
    const shade = (strength) => 0.25 + 0.75 * strength;
    for (const county of regions.counties) {
      const { color, strength } = store.status(county);
      setFill(county, color, shade(strength));
    }
    for (const town of regions.towns) {
      const { color, strength } = store.status(town);
      // 展開的那一區改由各村里呈現
      setFill(town, town === expanded ? null : color, shade(strength));
      for (const village of town.children) setFill(village, store.villageColor(village.code), 1);
    }

    const progress = (region) => {
      const { count, total } = store.status(region);
      return { progress: `${count}/${total}` };
    };
    map.getSource('county-points').setData(labelPoints(regions.counties, progress));
    map.getSource('town-points').setData(
      labelPoints(regions.towns, (town) => {
        const { count, total } = store.status(town);
        return villageProgress && count > 0 && count < total ? progress(town) : {};
      }),
    );
  }

  return {
    map, // 供除錯與測試使用
    paint,

    /** 村里界載入後呼叫一次。 */
    addVillages() {
      map.getSource('village').setData(regions.geojson.village);
      map.getSource('village-points').setData(
        labelPoints(regions.towns.flatMap((town) => town.children)),
      );
    },

    /** 滑鼠所指的地區。 */
    hoveredRegion: () => (pointer ? regions.byCode.get(regionAt(pointer)) : undefined),

    setPins(pins) {
      map.getSource('pins').setData({
        type: 'FeatureCollection',
        features: pins.map(({ id, name, lng, lat }) => ({
          type: 'Feature',
          properties: { id, name },
          geometry: { type: 'Point', coordinates: [lng, lat] },
        })),
      });
    },

    /** 是否在鄉鎮市區名稱下標示走過幾個村里。之後需要再呼叫 paint。 */
    setVillageProgress(visible) {
      villageProgress = visible;
    },

    /** expandedTown 只用於鄉鎮市區層級：顯示該區的村里。之後需要再呼叫 paint。 */
    setLevel(next, expandedTown = null) {
      level = next;
      expanded = expandedTown;
      const visible = new Set([...LEVEL_LAYERS[level], ...(expanded ? VILLAGE_LAYERS : [])]);
      for (const id of ALL_LEVEL_LAYERS) show([id], visible.has(id));

      const inside = expanded ? ['==', ['slice', ['get', 'code'], 0, 8], expanded.code] : null;
      for (const id of VILLAGE_LAYERS) map.setFilter(id, inside);
      map.setFilter('town-labels', expanded ? ['!=', ['get', 'code'], expanded.code] : null);
      // 看全臺時村里太密，放大後才畫界線與名稱
      map.setLayerZoomRange('village-line', expanded ? 0 : 9, 24);
      map.setLayerZoomRange('village-labels', expanded ? 10 : 11.5, 24);
      map.setLayerZoomRange('town-labels', 8.4, level === 'village' ? 12.5 : 24);

      // 顯示村里時加重區界與縣市界，才不會混在村里界之中
      const heavy = visible.has('village-line');
      for (const id of ['town-line', 'county-line']) {
        const { color, width } = BORDERS[id][heavy ? 'heavy' : 'normal'];
        map.setPaintProperty(id, 'line-color', color);
        map.setPaintProperty(id, 'line-width', width);
      }
    },

    setOverlay(name, visible) {
      show(OVERLAYS[name], visible);
    },

    setBasemap(next) {
      if (map.getLayer('basemap')) map.removeLayer('basemap');
      if (map.getSource('basemap')) map.removeSource('basemap');
      basemap = next;
      show(['land', ...WATER_LAYERS], next === 'none');
      if (next === 'none') return;
      map.addSource('basemap', {
        type: 'raster',
        tiles: [NLSC(next)],
        tileSize: 256,
        maxzoom: 18,
        attribution: '內政部國土測繪中心',
      });
      map.addLayer({ id: 'basemap', type: 'raster', source: 'basemap' }, 'town-fill');
    },

    select(region) {
      if (map.getLayer('selected')) map.removeLayer('selected');
      if (!region) return;
      map.addLayer(
        {
          id: 'selected',
          type: 'line',
          source: region.level,
          filter: ['==', ['get', 'code'], region.code],
          layout: { 'line-join': 'round' },
          paint: { 'line-color': INK, 'line-width': zoomed(6, 2, 13, 4) },
        },
        'afr-stations',
      );
    },

    /** 地區在畫面上夠大，可以點選裡面的村里。 */
    fillsView(region) {
      const [west, south, east, north] = region.bounds;
      const a = map.project([west, north]);
      const b = map.project([east, south]);
      const pad = padding(true);
      const { clientWidth, clientHeight } = map.getContainer();
      const share = Math.max(
        (b.x - a.x) / (clientWidth - pad.left - pad.right),
        (b.y - a.y) / (clientHeight - pad.top - pad.bottom),
      );
      return share >= 0.3;
    },

    /**
     * 在指定位置顯示卡片。移動地圖的幅度以整張卡片看得到為限；
     * 從搜尋結果選取時另外縮放：region 縮放到該地區，minZoom 則至少放大到該層級。
     * marker 為 false 時不另外加標記（地標本身已有圖示）。
     */
    showPopup({ lng, lat }, content, { region, minZoom, marker: marked = true, onClose }) {
      this.hidePopup();
      const marker = marked
        ? new maplibregl.Marker({ color: '#d9513c' }).setLngLat([lng, lat]).addTo(map)
        : null;
      const popup = new maplibregl.Popup({
        anchor: 'bottom',
        offset: marked ? 40 : 30,
        maxWidth: 'none',
        closeOnClick: false,
        focusAfterOpen: false,
      }).setLngLat([lng, lat]).setDOMContent(content).addTo(map);
      popup.on('close', () => {
        marker?.remove();
        if (openPopup === popup) {
          openPopup = null;
          onClose();
        }
      });
      openPopup = popup;

      const { clientWidth, clientHeight } = map.getContainer();
      const pad = desktop.matches
        ? { top: 72, bottom: 24, left: 320, right: 60 }
        : { top: 68, bottom: document.getElementById('panel').offsetHeight + 12, left: 8, right: 58 };
      const card = popup.getElement();
      const width = card.offsetWidth;
      const height = card.offsetHeight + 44; // 加上標記本身
      const clamp = (value, low, high) => Math.max(low, Math.min(value, Math.max(low, high)));
      const goal = (from) => ({
        x: clamp(from.x, pad.left + width / 2, clientWidth - pad.right - width / 2),
        y: clamp(from.y, pad.top + height, clientHeight - pad.bottom - 12),
      });
      if (region || minZoom) {
        let zoom = Math.max(map.getZoom(), minZoom ?? 0);
        if (region) {
          const [west, south, east, north] = region.bounds;
          ({ zoom } = map.cameraForBounds([[west, south], [east, north]], { padding: padding(), maxZoom: region.level === 'village' ? 15 : 13 }));
        }
        const center = {
          x: (pad.left + clientWidth - pad.right) / 2,
          y: (pad.top + clientHeight - pad.bottom + height) / 2,
        };
        const target = goal(center);
        map.easeTo({
          center: [lng, lat],
          zoom,
          offset: [target.x - clientWidth / 2, target.y - clientHeight / 2],
          duration: 900,
        });
      } else {
        const from = map.project([lng, lat]);
        const to = goal(from);
        if (from.x !== to.x || from.y !== to.y) {
          map.panBy([from.x - to.x, from.y - to.y], { duration: 350 });
        }
      }
    },

    hidePopup() {
      const current = openPopup;
      openPopup = null;
      current?.remove();
    },

    flyTo(region) {
      const [west, south, east, north] = region.bounds;
      map.fitBounds([[west, south], [east, north]], {
        padding: padding(true),
        maxZoom: region.level === 'village' ? 14.5 : 16,
        duration: 900,
      });
    },
  };
}
