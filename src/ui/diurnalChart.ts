// Written by AI on 2026.12.27 by model Gemini 4 Neon.
// Continuous WeatherSpark-style 10:00 to 21:00 felt-temperature comfort contour.
// Canvas draws ONLY the smooth colour field; text, rain dots, and selection frame are crisp HTML overlays
// so typography is never stretched at any screen width.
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

export function medianOf(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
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

export function yearColumns(months: readonly (readonly InspectedDay[] | null)[], order: readonly number[], labels: readonly string[], selectedMonths: ReadonlySet<number>): DiurnalColumn[] {
  return order.map((monthIndex, idx) => {
    const sample = months[monthIndex] ?? [];
    const hourlyFeels = Array.from({ length: 12 }, (_, h) => medianOf(sample.map(d => d.hourlyFeels[h])));
    const feelsAt14 = medianOf(sample.map(d => d.feelsInSunAt14C));
    const feelsAt21 = medianOf(sample.map(d => d.feelsInShadeAt21C));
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
  height?: number;
  showRainDots?: boolean;
  onSelectColumn?: (index: number) => void;
}>;

/** Smooth bilinear contour canvas + crisp 1:1 HTML overlay for temperatures, rain dots, and selection frame. */
export function renderDiurnalChart(options: DiurnalChartOptions): HTMLElement {
  const { columns, height = 86, showRainDots = true, onSelectColumn } = options;
  const wrap = el('div', 'diurnal-wrap');
  const stage = el('div', 'diurnal-canvas-wrap');
  stage.style.height = `${height}px`;

  const count = Math.max(1, columns.length);
  // Canvas renders ONLY the smooth bilinear colour field (zero text drawn on canvas, so CSS scaling never distorts glyphs).
  const canvas = document.createElement('canvas');
  canvas.className = 'diurnal-canvas';
  const wPx = Math.max(160, count * 24);
  const hPx = 96;
  canvas.width = wPx;
  canvas.height = hPx;

  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(wPx, hPx);
  const out = img.data;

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
      const alpha = columns[colIdx].selected ? 1 : 0.32;
      const idx = 4 * (py * wPx + px);
      out[idx] = Math.round(rgb[0] * alpha + 248 * (1 - alpha));
      out[idx + 1] = Math.round(rgb[1] * alpha + 250 * (1 - alpha));
      out[idx + 2] = Math.round(rgb[2] * alpha + 252 * (1 - alpha));
      out[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  // Subtle HTML guides & crisp non-distorted column overlay
  const overlay = el('div', 'diurnal-overlay');
  overlay.style.gridTemplateColumns = `repeat(${count}, minmax(0, 1fr))`;

  columns.forEach((col, index) => {
    const cell = el('button', `diurnal-col${col.selected ? ' selected' : ''}`);
    cell.type = 'button';
    cell.setAttribute('aria-label', `${col.label}: ${Math.round(col.feelsAt14)}° at 14:00, ${Math.round(col.feelsAt21)}° at 21:00`);
    if (onSelectColumn) cell.onclick = () => onSelectColumn(index);

    if (showRainDots && col.rainMm >= 0.5) {
      cell.append(el('span', `diurnal-rain-dot${col.rainMm >= 2 ? ' heavy' : ''}`));
    }
    if (col.selected) {
      cell.append(
        el('span', 'diurnal-t14', `${Math.round(col.feelsAt14)}°`),
        el('span', 'diurnal-t21', `${Math.round(col.feelsAt21)}°`),
      );
    }
    overlay.append(cell);
  });

  // Selection frame around contiguous selected stretch when a subset is active
  const firstSel = columns.findIndex(c => c.selected);
  const lastSel = columns.reduce((acc, c, i) => (c.selected ? i : acc), -1);
  let frame: HTMLElement | null = null;
  if (firstSel >= 0 && (firstSel > 0 || lastSel < count - 1)) {
    frame = el('div', 'diurnal-selection-frame');
    frame.style.left = `${(firstSel / count) * 100}%`;
    frame.style.width = `${((lastSel - firstSel + 1) / count) * 100}%`;
  }

  stage.append(canvas, el('div', 'diurnal-guide-14'), el('div', 'diurnal-guide-18'), overlay);
  if (frame) stage.append(frame);

  const labelsRow = el('div', 'diurnal-labels');
  labelsRow.style.gridTemplateColumns = `repeat(${count}, minmax(0, 1fr))`;
  columns.forEach((col, index) => {
    const lbl = el('button', `diurnal-label${col.selected ? ' selected' : ''}`, col.label);
    lbl.type = 'button';
    if (onSelectColumn) lbl.onclick = () => onSelectColumn(index);
    labelsRow.append(lbl);
  });

  wrap.append(stage, labelsRow);
  return wrap;
}
