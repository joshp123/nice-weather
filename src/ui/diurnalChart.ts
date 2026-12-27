// Written by AI on 2026.12.27 by model Gemini 4 Neon.
// Continuous WeatherSpark-style 10:00 to 21:00 felt-temperature comfort contour across days or months.
import type { InspectedDay } from '../engine';
import { el } from './dom';

export const THERMAL_STOPS = [
  { max: 14, label: '<14°', colour: '#7fa3d6', rgb: [127, 163, 214] as const },
  { max: 17, label: '14–17°', colour: '#9bc5e8', rgb: [155, 197, 232] as const },
  { max: 20, label: '17–20°', colour: '#8cd4d2', rgb: [140, 212, 210] as const },
  { max: 23, label: '20–23°', colour: '#7fd69e', rgb: [127, 214, 158] as const },
  { max: 28, label: '23–28°', colour: '#fbd45b', rgb: [251, 212, 91] as const },
  { max: Infinity, label: '28°+', colour: '#f4976c', rgb: [244, 151, 108] as const },
] as const;

function thermalRgb(celsius: number): readonly [number, number, number] {
  for (const stop of THERMAL_STOPS) if (celsius < stop.max) return stop.rgb;
  return THERMAL_STOPS[THERMAL_STOPS.length - 1].rgb;
}

export type DiurnalColumn = Readonly<{
  label: string;
  hourlyFeels: readonly number[]; // 12 values: 10:00..21:00
  feelsAt14: number;
  feelsAt21: number;
  rainMm: number;
  selected: boolean;
}>;

export function forecastColumns(days: readonly InspectedDay[], labels: readonly string[], startIdx: number, endIdx: number): DiurnalColumn[] {
  return days.map((day, index) => ({
    label: labels[index] ?? String(index + 1),
    hourlyFeels: day.hourlyFeels,
    feelsAt14: day.feelsInSunAt14C,
    feelsAt21: day.feelsInShadeAt21C,
    rainMm: day.rainMm,
    selected: index >= startIdx && index <= endIdx,
  }));
}

export function yearColumns(months: readonly (readonly InspectedDay[])[], order: readonly number[], labels: readonly string[], selectedMonths: ReadonlySet<number>): DiurnalColumn[] {
  return order.map((monthIndex, idx) => {
    const sample = months[monthIndex] ?? [];
    const medianAt = (vals: number[]) => {
      if (!vals.length) return 15;
      const sorted = [...vals].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };
    const hourlyFeels = Array.from({ length: 12 }, (_, h) => medianAt(sample.map(d => d.hourlyFeels[h])));
    const feelsAt14 = medianAt(sample.map(d => d.feelsInSunAt14C));
    const feelsAt21 = medianAt(sample.map(d => d.feelsInShadeAt21C));
    const rainMm = sample.length ? sample.reduce((s, d) => s + d.rainMm, 0) / sample.length : 0;
    return {
      label: labels[idx] ?? '',
      hourlyFeels,
      feelsAt14,
      feelsAt21,
      rainMm,
      selected: selectedMonths.has(monthIndex + 1),
    };
  });
}

export function renderThermalLegend(showRainKey = true): HTMLElement {
  const row = el('div', 'thermal-legend');
  for (const stop of THERMAL_STOPS) {
    const sw = el('span', 'thermal-swatch');
    sw.style.background = stop.colour;
    row.append(el('span', 'thermal-key', sw, stop.label));
  }
  if (showRainKey) {
    const dot = el('span', 'rain-key-dot');
    row.append(el('span', 'thermal-key rain-key', dot, 'Rain ≥ 0.5 mm'));
  }
  return row;
}

export type DiurnalChartOptions = Readonly<{
  columns: readonly DiurnalColumn[];
  width?: number;
  height?: number;
  showRainDots?: boolean;
  onSelectColumn?: (index: number) => void;
}>;

/** Draws a smooth bilinear temperature contour canvas with overlaid 14:00 & 21:00 readouts and active window framing. */
export function renderDiurnalChart(options: DiurnalChartOptions): HTMLElement {
  const { columns, height = 96, showRainDots = true, onSelectColumn } = options;
  const wrap = el('div', 'diurnal-wrap');
  const canvasWrap = el('div', 'diurnal-canvas-wrap');
  const canvas = document.createElement('canvas');
  canvas.className = 'diurnal-canvas';
  const count = Math.max(1, columns.length);
  const logicalW = options.width ?? Math.max(220, count * 20);
  const logicalH = height;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(logicalW * dpr);
  canvas.height = Math.round(logicalH * dpr);
  canvas.style.height = `${logicalH}px`;

  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(canvas.width, canvas.height);
  const out = img.data;
  const wPx = canvas.width;
  const hPx = canvas.height;

  // Smooth bilinear interpolation across column index (x) and hour 10:00..21:00 (y)
  for (let py = 0; py < hPx; py++) {
    const hr = (py / Math.max(1, hPx - 1)) * 11;
    const h0 = Math.floor(hr);
    const h1 = Math.min(11, h0 + 1);
    const fy = hr - h0;
    for (let px = 0; px < wPx; px++) {
      const colPos = (px + 0.5) / wPx * count - 0.5;
      const c0 = Math.max(0, Math.min(count - 1, Math.floor(colPos)));
      const c1 = Math.max(0, Math.min(count - 1, c0 + 1));
      const fx = Math.max(0, Math.min(1, colPos - c0));
      const t00 = columns[c0].hourlyFeels[h0];
      const t10 = columns[c1].hourlyFeels[h0];
      const t01 = columns[c0].hourlyFeels[h1];
      const t11 = columns[c1].hourlyFeels[h1];
      const temp = (t00 * (1 - fx) + t10 * fx) * (1 - fy) + (t01 * (1 - fx) + t11 * fx) * fy;
      const rgb = thermalRgb(temp);
      const colIdx = Math.min(count - 1, Math.floor(px / wPx * count));
      const selected = columns[colIdx].selected;
      // Blend unselected columns softly towards paper white so the active stretch stands out cleanly
      const alpha = selected ? 1 : 0.34;
      const idx = 4 * (py * wPx + px);
      out[idx] = Math.round(rgb[0] * alpha + 248 * (1 - alpha));
      out[idx + 1] = Math.round(rgb[1] * alpha + 250 * (1 - alpha));
      out[idx + 2] = Math.round(rgb[2] * alpha + 252 * (1 - alpha));
      out[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  ctx.scale(dpr, dpr);
  const colW = logicalW / count;

  // Subtle vertical column separators & horizontal 14:00 / 18:00 dashed guides
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  ctx.lineWidth = 0.75;
  for (let i = 1; i < count; i++) {
    const x = i * colW;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, logicalH);
    ctx.stroke();
  }
  ctx.setLineDash([2, 3]);
  ctx.strokeStyle = 'rgba(15, 32, 48, 0.16)';
  for (const hrFrac of [4 / 11, 8 / 11]) {
    const y = hrFrac * logicalH;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(logicalW, y);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // Crisp frame around the selected contiguous stretch (when a subset is selected)
  const firstSel = columns.findIndex(c => c.selected);
  const lastSel = columns.reduce((acc, c, i) => (c.selected ? i : acc), -1);
  if (firstSel >= 0 && (firstSel > 0 || lastSel < count - 1)) {
    const fx = firstSel * colW + 1;
    const fw = (lastSel - firstSel + 1) * colW - 2;
    ctx.strokeStyle = '#102436';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(fx, 1, Math.max(4, fw), logicalH - 2, 4);
    ctx.stroke();
  }

  // Overlaid 14:00 & 21:00 temperatures + rain dots on selected columns
  const selectedCount = columns.filter(c => c.selected).length;
  const fontSize = count > 10 ? 9.5 : 10.5;
  ctx.font = `600 ${fontSize}px Barlow, system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const y14 = (4 / 11) * logicalH;
  const y21 = logicalH - 10;

  columns.forEach((col, index) => {
    const cx = (index + 0.5) * colW;
    if (showRainDots && col.rainMm >= 0.5) {
      ctx.beginPath();
      ctx.arc(cx, 8, col.rainMm >= 2 ? 3.2 : 2.5, 0, Math.PI * 2);
      ctx.fillStyle = col.selected ? '#2669c8' : 'rgba(38, 105, 200, 0.35)';
      ctx.fill();
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }
    if (!col.selected) return;
    // Skip every other label only if ultra-narrow
    if (colW < 18 && selectedCount > 9 && index % 2 === 1) return;
    ctx.fillStyle = '#0f2030';
    ctx.fillText(`${Math.round(col.feelsAt14)}°`, cx, y14);
    ctx.fillText(`${Math.round(col.feelsAt21)}°`, cx, y21);
  });

  if (onSelectColumn) {
    canvas.style.cursor = 'pointer';
    canvas.addEventListener('click', event => {
      const rect = canvas.getBoundingClientRect();
      const idx = Math.max(0, Math.min(count - 1, Math.floor(((event.clientX - rect.left) / rect.width) * count)));
      onSelectColumn(idx);
    });
  }

  canvasWrap.append(canvas);

  // X-axis column labels aligned directly beneath the canvas
  const labelsRow = el('div', 'diurnal-labels');
  labelsRow.style.gridTemplateColumns = `repeat(${count}, minmax(0, 1fr))`;
  columns.forEach((col, index) => {
    const lbl = el('button', `diurnal-label${col.selected ? ' selected' : ''}`, col.label);
    lbl.type = 'button';
    if (onSelectColumn) lbl.onclick = () => onSelectColumn(index);
    labelsRow.append(lbl);
  });

  wrap.append(canvasWrap, labelsRow);
  return wrap;
}
