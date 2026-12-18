// 地圖：底圖、行政區、鐵路、山頭等圖層，以及點擊與滑鼠移動。

import * as maplibregl from '../vendor/maplibre-gl/maplibre-gl.mjs';
import { HEX } from './store.js';

const HOME = [[119.2, 21.85], [122.1, 25.35]];
const FONT = ['PingFang TC', 'Noto Sans TC', 'Microsoft JhengHei'];
const INK = '#17303a';
const HALO = 'rgba(255, 255, 255, 0.9)';

const NLSC = (layer) =>
  `https://wmts.nlsc.gov.tw/wmts/${layer}/default/GoogleMapsCompatible/{z}/{y}/{x}`;

/** 勾選項目 → 地圖圖層 */
const OVERLAYS = {
  peaks: ['peaks'],
  hsr: ['hsr-casing', 'hsr-line', 'hsr-stations', 'hsr-labels'],
  tra: ['tra-line', 'tra-dash', 'tra-stations', 'tra-labels'],
  afr: ['afr-line', 'afr-stations', 'afr-labels'],
};

const LEVEL_LAYERS = {
  town: ['town-fill', 'town-line', 'town-labels', 'county-names-far'],
  county: ['county-fill', 'county-labels'],
};

const zoomed = (...stops) => ['interpolate', ['linear'], ['zoom'], ...stops];
const system = (id) => ['==', ['get', 'system'], id];

const labelPoints = (list, extra = () => ({})) => ({
  type: 'FeatureCollection',
  features: list.map((region) => ({
    type: 'Feature',
    properties: {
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
      'town-points': { type: 'geojson', data: labelPoints(regions.towns) },
      'county-points': { type: 'geojson', data: labelPoints(regions.counties) },
      rail: { type: 'geojson', data: 'data/rail-lines.json' },
      stations: { type: 'geojson', data: 'data/rail-stations.json' },
      peaks: { type: 'geojson', data: 'data/peaks.json' },
    },
    layers: [
      { id: 'sea', type: 'background', paint: { 'background-color': '#cfe0e6' } },
      { id: 'land', type: 'fill', source: 'county', paint: { 'fill-color': '#f7f8f5' } },
      fill('town'),
      fill('county'),
      line('town-line', 'town', {
        paint: { 'line-color': '#a9b9bf', 'line-width': zoomed(6, 0.4, 9, 0.9, 13, 1.6) },
      }),
      line('county-line', 'county', {
        paint: { 'line-color': '#7b929b', 'line-width': zoomed(6, 0.9, 9, 1.8, 13, 3) },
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
      stationLabels('afr', '#7a3222', 10.5, 12),
      stationLabels('tra', '#39464c', 9.5, zoomed(9.5, 11, 13, 14)),
      label('town-labels', 'town-points', {
        minzoom: 8.4,
        layout: {
          'text-field': ['get', 'name'],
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
      stationLabels('hsr', '#b84a0c', 7.5, zoomed(7.5, 11, 13, 15), '高鐵'),
    ],
  };
}

export async function createMap(regions, { onPick, onHover }) {
  const desktop = matchMedia('(min-width: 761px)');
  const padding = () =>
    desktop.matches
      ? { top: 24, bottom: 24, left: 320, right: 40 }
      : { top: 72, bottom: 130, left: 12, right: 12 };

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
  map.addImage('peak-minor', triangle('#6b9a7c', 12), { pixelRatio: 2 });
  await map.once('load');

  let level = 'town';
  let basemap = 'none';

  const regionAt = (point) => map.queryRenderedFeatures(point, { layers: [`${level}-fill`] })[0]?.id;

  map.on('click', (event) => {
    const code = regionAt(event.point);
    if (code) onPick(regions.byCode.get(code));
  });

  if (matchMedia('(hover: hover)').matches) {
    const spots = ['peaks', 'hsr-stations', 'tra-stations', 'afr-stations'];
    const describe = (point) => {
      const { x, y } = point;
      const [spot] = map.queryRenderedFeatures([[x - 4, y - 4], [x + 4, y + 4]], { layers: spots });
      if (spot?.layer.id === 'peaks') {
        const { name, ele, baiyue } = spot.properties;
        return [name, ele && `${ele} m`, baiyue && '百岳'].filter(Boolean).join('　');
      }
      if (spot) {
        const prefix = { hsr: '高鐵', tra: '臺鐵', afr: '林鐵' }[spot.properties.system];
        return `${prefix}${spot.properties.name}站`;
      }
      const region = regions.byCode.get(regionAt(point));
      return region && (region.county ? `${region.county.name} ${region.name}` : region.name);
    };
    map.on('mousemove', (event) => onHover(describe(event.point), event.point));
    map.on('mouseout', () => onHover(null));
    map.on('movestart', () => onHover(null));
  }

  const show = (ids, visible) =>
    ids.forEach((id) => map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none'));

  /** 有底圖時降低填色濃度，讓底圖透出來。 */
  const opacity = (strength) => (basemap === 'none' ? 0.88 : 0.55) * strength;

  function paint(store) {
    for (const town of regions.towns) {
      const color = store.color(town.code);
      map.setFeatureState(
        { source: 'town', id: town.code },
        { color: HEX[color] ?? null, opacity: color ? opacity(1) : 0 },
      );
    }
    for (const county of regions.counties) {
      const { color, strength } = store.county(county);
      map.setFeatureState(
        { source: 'county', id: county.code },
        { color: HEX[color] ?? null, opacity: color ? opacity(0.25 + 0.75 * strength) : 0 },
      );
    }
    map.getSource('county-points').setData(
      labelPoints(regions.counties, (county) => {
        const { count, total } = store.county(county);
        return { progress: `${count}/${total}` };
      }),
    );
  }

  return {
    map, // 供除錯與測試使用
    paint,

    setLevel(next) {
      level = next;
      show(LEVEL_LAYERS.town, level === 'town');
      show(LEVEL_LAYERS.county, level === 'county');
    },

    setOverlay(name, visible) {
      show(OVERLAYS[name], visible);
    },

    setBasemap(next) {
      if (map.getLayer('basemap')) map.removeLayer('basemap');
      if (map.getSource('basemap')) map.removeSource('basemap');
      basemap = next;
      map.setLayoutProperty('land', 'visibility', next === 'none' ? 'visible' : 'none');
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

    flyTo(region) {
      const [west, south, east, north] = region.bounds;
      map.fitBounds([[west, south], [east, north]], {
        padding: padding(),
        maxZoom: 12.5,
        duration: 900,
      });
    },
  };
}
