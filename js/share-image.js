// 把上色結果畫成一張可以分享的圖片。直接用界線資料繪製，與畫面上的縮放位置無關。

import { toHex } from './store.js';

const WIDTH = 1080;
const HEIGHT = 1350;
const FONT = '"PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif';
const INK = '#17303a';
const INK_SOFT = '#55707b';

const mercator = (lat) => (Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) * 180) / Math.PI;

/** 把經緯度範圍放進指定的方框，維持比例並置中。 */
function projection([west, south, east, north], [x, y, width, height]) {
  const top = mercator(north);
  const bottom = mercator(south);
  const scale = Math.min(width / (east - west), height / (top - bottom));
  const left = x + (width - (east - west) * scale) / 2;
  const upper = y + (height - (top - bottom) * scale) / 2;
  return ([lng, lat]) => [left + (lng - west) * scale, upper + (top - mercator(lat)) * scale];
}

function trace(context, geometry, project) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  context.beginPath();
  for (const rings of polygons) {
    for (const ring of rings) {
      ring.forEach((point, i) => {
        const [x, y] = project(point);
        if (i) context.lineTo(x, y);
        else context.moveTo(x, y);
      });
      context.closePath();
    }
  }
}

/** 本島與澎湖、蘭嶼、綠島畫在主圖，金門與馬祖另外放在左下角。 */
const FRAMES = [
  { bounds: [119.28, 21.87, 122.05, 25.33], box: [190, 90, 850, 1190] },
  { bounds: [119.88, 25.93, 120.52, 26.4], box: [64, 930, 250, 170], label: '馬祖' },
  { bounds: [118.18, 24.36, 118.52, 24.56], box: [64, 1130, 250, 130], label: '金門' },
];

export async function drawShareImage({ regions, store, level, title }) {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const context = canvas.getContext('2d');
  context.lineJoin = 'round';
  context.fillStyle = '#cfe0e6';
  context.fillRect(0, 0, WIDTH, HEIGHT);

  const unit = level === 'county' ? 'county' : 'town';
  for (const { bounds, box, label } of FRAMES) {
    const project = projection(bounds, box);
    context.save();
    context.beginPath();
    if (label) context.roundRect(...box, 14);
    else context.rect(0, 0, WIDTH, HEIGHT);
    context.clip();
    if (label) {
      context.fillStyle = 'rgba(255, 255, 255, 0.35)';
      context.fillRect(...box);
    }
    // 福建省的代碼以 09 開頭；烏坵孤懸海上，畫在主圖會落在標題後面
    const shown = (feature) => feature.properties.code.startsWith('09') === Boolean(label);
    for (const feature of regions.geojson[unit].features.filter(shown)) {
      const { color, strength } = store.status(regions.byCode.get(feature.properties.code));
      trace(context, feature.geometry, project);
      context.fillStyle = '#f7f8f5';
      context.fill('evenodd');
      if (color) {
        context.globalAlpha = 0.88 * (0.25 + 0.75 * strength);
        context.fillStyle = toHex(color);
        context.fill('evenodd');
        context.globalAlpha = 1;
      }
      context.strokeStyle = '#a9b9bf';
      context.lineWidth = 0.8;
      context.stroke();
    }
    for (const feature of regions.geojson.county.features.filter(shown)) {
      trace(context, feature.geometry, project);
      context.strokeStyle = '#6b838d';
      context.lineWidth = 1.6;
      context.stroke();
    }
    context.restore();
    if (label) {
      context.fillStyle = INK_SOFT;
      context.font = `22px ${FONT}`;
      context.textAlign = 'left';
      context.fillText(label, box[0] + 14, box[1] + 32);
    }
  }

  const write = (text, x, y, size, color = INK, weight = 400) => {
    context.font = `${weight} ${size}px ${FONT}`;
    context.fillStyle = color;
    context.fillText(text, x, y);
    return context.measureText(text).width;
  };
  const count = (list) => list.filter((region) => store.status(region).color).length;

  context.textAlign = 'left';
  write(title, 64, 112, 46, INK, 600);
  const wide = write(String(count(regions.towns)), 60, 248, 132, INK, 600);
  write(`/ ${regions.towns.length} 鄉鎮市區`, 60 + wide + 16, 246, 34, INK_SOFT);
  write(`走過 ${count(regions.counties)} / ${regions.counties.length} 個縣市`, 64, 306, 34, INK_SOFT);

  context.textAlign = 'right';
  write(`${location.host}${location.pathname}`.replace(/\/$/, ''), WIDTH - 48, HEIGHT - 62, 26, INK, 600);
  write('圖資：內政部國土測繪中心', WIDTH - 48, HEIGHT - 30, 20, INK_SOFT);

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('無法產生圖片'))), 'image/png');
  });
}
