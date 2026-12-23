// Два главных оттенка обложки для фонового свечения.
// i.ytimg.com отдаёт Access-Control-Allow-Origin: *, поэтому пиксели можно читать.
import { thumb } from './youtube.js';

const FALLBACK = { h1: 6, s1: 62, h2: 32, s2: 55 };
const BINS = 18;
const cache = new Map();

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function toHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === r) h = ((g - b) / d + 6) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

function analyse(img) {
  const w = 32;
  const h = 24;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;

  const bins = Array.from({ length: BINS }, () => ({ weight: 0, sat: 0, x: 0, y: 0 }));
  let total = 0;
  for (let i = 0; i < px.length; i += 4) {
    const [hue, sat, light] = toHsl(px[i], px[i + 1], px[i + 2]);
    if (light < 0.08 || light > 0.95) continue; // чёрные поля и пересветы
    const weight = sat * (1 - Math.abs(2 * light - 1));
    const bin = bins[Math.floor(hue / (360 / BINS)) % BINS];
    const rad = (hue * Math.PI) / 180;
    bin.weight += weight;
    bin.sat += sat * weight;
    bin.x += Math.cos(rad) * weight;
    bin.y += Math.sin(rad) * weight;
    total += weight;
  }
  if (total < 12) return { h1: 30, s1: 12, h2: 220, s2: 10 }; // почти чёрно-белая обложка

  const describe = (bin) => ({
    hue: Math.round((Math.atan2(bin.y, bin.x) * 180) / Math.PI + 360) % 360,
    sat: Math.round(Math.min(72, Math.max(34, (bin.sat / bin.weight) * 100)))
  });
  const ranked = bins.map((bin, i) => ({ bin, i })).sort((a, b) => b.bin.weight - a.bin.weight);
  const first = ranked[0];
  const second = ranked.find(({ bin, i }) => {
    const gap = Math.abs(i - first.i);
    return bin.weight > total * 0.05 && Math.min(gap, BINS - gap) >= 2;
  }) || first;

  const a = describe(first.bin);
  const b = describe(second.bin);
  return { h1: a.hue, s1: a.sat, h2: b.hue, s2: b.sat };
}

export async function paletteFor(id) {
  if (!id) return FALLBACK;
  if (cache.has(id)) return cache.get(id);
  try {
    const palette = analyse(await loadImage(thumb(id, 'default')));
    cache.set(id, palette);
    return palette;
  } catch {
    return FALLBACK;
  }
}
