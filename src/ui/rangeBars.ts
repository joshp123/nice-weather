// Written by AI on 2026.12.27 by model Gemini 4 Neon.
// Shared fixed-scale range bars with shaded taste comfort zones (Apple Weather / WeatherSpark / ECMWF grammar).
import type { InspectedDay, Taste } from '../engine';
import { el } from './dom';

export type RangeMetricId = 'sunShade' | 'walkHome' | 'rain' | 'wind' | 'humidity';

export type RangeRowSpec = Readonly<{
  id: RangeMetricId;
  title: string;
  subtitle: (taste: Taste) => string;
  icon: string;
}>;

const ICONS: Record<RangeMetricId, string> = {
  sunShade: '<svg class="row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4"/></svg>',
  walkHome: '<svg class="row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/></svg>',
  rain: '<svg class="row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.2"/><path d="M8 19v2m4-1v2m4-3v2"/></svg>',
  wind: '<svg class="row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M17.7 7.7a2.5 2.5 0 1 1 1.8 4.3H2m7.6-7.4A2 2 0 1 1 11 8H2m10.6 11.4A2 2 0 1 0 14 16H2"/></svg>',
  humidity: '<svg class="row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 2.7C12 2.7 5.5 10 5.5 14.5a6.5 6.5 0 0 0 13 0C18.5 10 12 2.7 12 2.7z"/></svg>',
};

export const RANGE_ROW_SPECS: readonly RangeRowSpec[] = [
  { id: 'sunShade', title: 'Sun / shade', subtitle: t => `Sun ≥ ${Math.round(23 + t.warmShift)}° · Shade ≤ ${Math.round(28 - t.heatShift)}°`, icon: ICONS.sunShade },
  { id: 'walkHome', title: 'Walk home', subtitle: t => `${Math.round(19 + t.eveningShift)}–${Math.round(28 - t.heatShift)}° at 21:00`, icon: ICONS.walkHome },
  { id: 'rain', title: 'Rain', subtitle: () => 'Wet ≥ 0.5 mm', icon: ICONS.rain },
  { id: 'wind', title: 'Wind', subtitle: t => `Up to ${Math.round(15 + t.windShift)} km/h`, icon: ICONS.wind },
  { id: 'humidity', title: 'Dew point', subtitle: t => `Up to ${Math.round(16 + t.humidityShift)}°`, icon: ICONS.humidity },
];

export type Distribution = Readonly<{
  center: number;
  low: number; // full min (forecast) or 10th/outer low (climate)
  q25: number; // inner capsule low
  q75: number; // inner capsule high
  high: number; // full max (forecast) or 90th/outer high (climate)
}>;

export type PlaceRangeSummary = Readonly<{
  kind: 'forecast' | 'climate';
  dayCount: number;
  monthCount: number;
  sun: Distribution & Readonly<{ minLabel: string }>;
  shade: Distribution & Readonly<{ maxLabel: string }>;
  walk: Distribution & Readonly<{ minLabel: string; maxLabel: string }>;
  rain: Distribution & Readonly<{ wetDays: number; wetDaysPerMonth: number; maxLabel: string }>;
  wind: Distribution & Readonly<{ maxLabel: string }>;
  dew: Distribution & Readonly<{ maxLabel: string }>;
}>;

function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarizeValues(values: readonly number[], isClimate: boolean): Distribution {
  if (!values.length) return { center: 0, low: 0, q25: 0, q75: 0, high: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (!isClimate) {
    return { center: mean, low: sorted[0], q25: sorted[0], q75: sorted[sorted.length - 1], high: sorted[sorted.length - 1] };
  }
  return {
    center: quantile(sorted, 0.5),
    low: quantile(sorted, 0.1),
    q25: quantile(sorted, 0.25),
    q75: quantile(sorted, 0.75),
    high: quantile(sorted, 0.9),
  };
}

export function summarizeForecastRange(days: readonly InspectedDay[], labels: readonly string[]): PlaceRangeSummary {
  const pickExt = (fn: (d: InspectedDay) => number, mode: 'min' | 'max') => {
    let bestIdx = 0;
    for (let i = 1; i < days.length; i++) {
      if (mode === 'min' ? fn(days[i]) < fn(days[bestIdx]) : fn(days[i]) > fn(days[bestIdx])) bestIdx = i;
    }
    return { val: fn(days[bestIdx]), label: labels[bestIdx] ?? '' };
  };
  const sunMin = pickExt(d => d.feelsInSunAt14C, 'min');
  const shadeMax = pickExt(d => d.feelsInShadeAt15C, 'max');
  const walkMin = pickExt(d => d.feelsInShadeAt21C, 'min');
  const walkMax = pickExt(d => d.feelsInShadeAt21C, 'max');
  const rainMax = pickExt(d => d.rainMm, 'max');
  const windMax = pickExt(d => d.windKmh, 'max');
  const dewMax = pickExt(d => d.dewPointC, 'max');
  const wetDays = days.filter(d => d.rainMm >= 0.5).length;

  return {
    kind: 'forecast',
    dayCount: days.length,
    monthCount: 0,
    sun: { ...summarizeValues(days.map(d => d.feelsInSunAt14C), false), minLabel: `${Math.round(sunMin.val)}° sun · ${sunMin.label}` },
    shade: { ...summarizeValues(days.map(d => d.feelsInShadeAt15C), false), maxLabel: `${Math.round(shadeMax.val)}° shade · ${shadeMax.label}` },
    walk: { ...summarizeValues(days.map(d => d.feelsInShadeAt21C), false), minLabel: `Min ${Math.round(walkMin.val)}° · ${walkMin.label}`, maxLabel: `Max ${Math.round(walkMax.val)}° · ${walkMax.label}` },
    rain: { ...summarizeValues(days.map(d => d.rainMm), false), wetDays, wetDaysPerMonth: 0, maxLabel: `${rainMax.val.toFixed(1)} mm · ${rainMax.label}` },
    wind: { ...summarizeValues(days.map(d => d.windKmh), false), maxLabel: `${Math.round(windMax.val)} km/h · ${windMax.label}` },
    dew: { ...summarizeValues(days.map(d => d.dewPointC), false), maxLabel: `${Math.round(dewMax.val)}° · ${dewMax.label}` },
  };
}

export function summarizeClimateRange(months: readonly (readonly InspectedDay[])[], selectedMonthNumbers: readonly number[], monthNames: readonly string[]): PlaceRangeSummary {
  const flat: InspectedDay[] = [];
  const monthMeans = selectedMonthNumbers.map(m => {
    const sample = months[m - 1] ?? [];
    flat.push(...sample);
    const mean = (fn: (d: InspectedDay) => number) => sample.length ? sample.reduce((s, d) => s + fn(d), 0) / sample.length : 0;
    return {
      name: monthNames[m - 1] ?? '',
      sun: mean(d => d.feelsInSunAt14C),
      shade: mean(d => d.feelsInShadeAt15C),
      walk: mean(d => d.feelsInShadeAt21C),
      rain: mean(d => d.rainMm),
      wind: mean(d => d.windKmh),
      dew: mean(d => d.dewPointC),
      wetShare: sample.length ? sample.filter(d => d.rainMm >= 0.5).length / sample.length : 0,
    };
  });
  const pickMonth = (fn: (m: typeof monthMeans[number]) => number, mode: 'min' | 'max') => {
    let best = monthMeans[0];
    for (const m of monthMeans) if (mode === 'min' ? fn(m) < fn(best) : fn(m) > fn(best)) best = m;
    return best;
  };
  const coolSun = pickMonth(m => m.sun, 'min');
  const hotShade = pickMonth(m => m.shade, 'max');
  const coolWalk = pickMonth(m => m.walk, 'min');
  const hotWalk = pickMonth(m => m.walk, 'max');
  const wetMonth = pickMonth(m => m.rain, 'max');
  const windyMonth = pickMonth(m => m.wind, 'max');
  const humidMonth = pickMonth(m => m.dew, 'max');
  const avgWetShare = monthMeans.reduce((s, m) => s + m.wetShare, 0) / Math.max(1, monthMeans.length);

  return {
    kind: 'climate',
    dayCount: flat.length,
    monthCount: selectedMonthNumbers.length,
    sun: { ...summarizeValues(flat.map(d => d.feelsInSunAt14C), true), minLabel: `${Math.round(coolSun.sun)}° sun · ${coolSun.name}` },
    shade: { ...summarizeValues(flat.map(d => d.feelsInShadeAt15C), true), maxLabel: `${Math.round(hotShade.shade)}° shade · ${hotShade.name}` },
    walk: { ...summarizeValues(flat.map(d => d.feelsInShadeAt21C), true), minLabel: `${Math.round(coolWalk.walk)}° · ${coolWalk.name}`, maxLabel: `${Math.round(hotWalk.walk)}° · ${hotWalk.name}` },
    rain: { ...summarizeValues(flat.map(d => d.rainMm), true), wetDays: Math.round(avgWetShare * 30.4 * selectedMonthNumbers.length), wetDaysPerMonth: Math.round(avgWetShare * 30.4), maxLabel: `${wetMonth.rain.toFixed(1)} mm/d · ${wetMonth.name}` },
    wind: { ...summarizeValues(flat.map(d => d.windKmh), true), maxLabel: `${Math.round(windyMonth.wind)} km/h · ${windyMonth.name}` },
    dew: { ...summarizeValues(flat.map(d => d.dewPointC), true), maxLabel: `${Math.round(humidMonth.dew)}° · ${humidMonth.name}` },
  };
}

type TrackOptions = Readonly<{
  min: number;
  max: number;
  lowLabel: string;
  highLabel: string;
  goodMin: number;
  goodMax: number;
  dist: Distribution;
  outLowColour: string;
  outHighColour: string;
  showWhiskers: boolean;
}>;

/** Renders one fixed-scale track with a shaded green taste zone and colour-split range capsule + median dot. */
function renderTrack(opts: TrackOptions): HTMLElement {
  const { min, max, lowLabel, highLabel, goodMin, goodMax, dist, outLowColour, outHighColour, showWhiskers } = opts;
  const pct = (v: number) => Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100));
  const row = el('div', 'range-track-row');
  const track = el('div', 'range-track');

  // Shaded green comfort zone behind the data
  const zone = el('div', 'range-zone');
  const zL = pct(goodMin), zR = pct(goodMax);
  zone.style.left = `${zL}%`;
  zone.style.width = `${Math.max(1, zR - zL)}%`;
  track.append(zone);

  // Outer whiskers for historical distribution (10th to 90th percentile / sampled spread)
  const addSegment = (a: number, b: number, className: string, colour: string) => {
    if (b <= a + 0.001) return;
    const seg = el('div', className);
    seg.style.left = `${pct(a)}%`;
    seg.style.width = `${Math.max(0.8, pct(b) - pct(a))}%`;
    seg.style.background = colour;
    track.append(seg);
  };

  const splitAndDraw = (lo: number, hi: number, className: string) => {
    const cLo = Math.max(min, Math.min(max, lo));
    const cHi = Math.max(cLo, Math.min(max, hi));
    addSegment(cLo, Math.min(cHi, goodMin), className, outLowColour);
    addSegment(Math.max(cLo, goodMin), Math.min(cHi, goodMax), className, '#1b7a52');
    addSegment(Math.max(cLo, goodMax), cHi, className, outHighColour);
  };

  if (showWhiskers && dist.high > dist.low + 0.05) {
    splitAndDraw(dist.low, dist.high, 'range-whisker');
    for (const end of [dist.low, dist.high]) {
      const cap = el('div', 'range-cap');
      cap.style.left = `${pct(end)}%`;
      cap.style.background = end < goodMin ? outLowColour : end > goodMax ? outHighColour : '#1b7a52';
      track.append(cap);
    }
  }

  // Main capsule (full min–max for forecast stretch, middle 50% IQR for typical year)
  if (dist.q75 > dist.q25 + 0.05) {
    splitAndDraw(dist.q25, dist.q75, 'range-capsule');
  }

  // Median / average dot
  const dot = el('div', 'range-dot');
  dot.style.left = `${pct(dist.center)}%`;
  track.append(dot);

  row.append(el('span', 'range-end', lowLabel), track, el('span', 'range-end', highLabel));
  return row;
}

/** Renders one city's cell for a given metric row (header value + exception + fixed-scale track). */
export function renderRangeCell(metric: RangeMetricId, summary: PlaceRangeSummary, taste: Taste): HTMLElement {
  const warmFloor = 23 + taste.warmShift;
  const heatCeil = 28 - taste.heatShift;
  const eveFloor = 19 + taste.eveningShift;
  const windCeil = 15 + taste.windShift;
  const dewCeil = 16 + taste.humidityShift;
  const showWhiskers = summary.kind === 'climate';

  let primary = '';
  let note = '';
  let tint: '' | 'tint-cold' | 'tint-wind' | 'tint-warn' = '';
  let noteClass = '';
  const tracks: HTMLElement[] = [];

  if (metric === 'sunShade') {
    primary = `${Math.round(summary.sun.center)}° / ${Math.round(summary.shade.center)}°`;
    const tooHot = summary.shade.high > heatCeil + 1;
    const tooCold = summary.sun.low < warmFloor - 3;
    if (tooHot) {
      note = summary.shade.maxLabel;
      tint = 'tint-warn';
      noteClass = 'note-warn';
    } else if (tooCold) {
      note = summary.sun.minLabel;
      tint = 'tint-cold';
      noteClass = 'note-cold';
    } else {
      note = summary.kind === 'forecast' ? 'Warm all week' : 'Warm across stretch';
      noteClass = 'note-good';
    }
    tracks.push(
      renderTrack({ min: -10, max: 45, lowLabel: '-10°', highLabel: '45°', goodMin: warmFloor, goodMax: 45, dist: summary.sun, outLowColour: '#2d6cb5', outHighColour: '#d94e34', showWhiskers }),
      renderTrack({ min: -10, max: 45, lowLabel: '-10°', highLabel: '45°', goodMin: -10, goodMax: heatCeil, dist: summary.shade, outLowColour: '#2d6cb5', outHighColour: '#d94e34', showWhiskers }),
    );
  } else if (metric === 'walkHome') {
    primary = `${Math.round(summary.walk.center)}°`;
    const tooHot = summary.walk.high > heatCeil + 1;
    const tooCold = summary.walk.low < eveFloor - 3;
    if (tooHot) {
      note = summary.walk.maxLabel;
      tint = 'tint-warn';
      noteClass = 'note-warn';
    } else if (tooCold) {
      note = summary.walk.minLabel;
      tint = 'tint-cold';
      noteClass = 'note-cold';
    } else {
      note = summary.walk.minLabel;
      noteClass = 'note-muted';
    }
    tracks.push(renderTrack({ min: -10, max: 35, lowLabel: '-10°', highLabel: '35°', goodMin: eveFloor, goodMax: heatCeil, dist: summary.walk, outLowColour: '#2d6cb5', outHighColour: '#d94e34', showWhiskers }));
  } else if (metric === 'rain') {
    if (summary.kind === 'forecast') {
      primary = summary.rain.wetDays === 0 ? '0 wet days' : summary.rain.wetDays === 1 ? '1 wet day' : `${summary.rain.wetDays} wet days`;
      if (summary.rain.wetDays === 0) { note = 'Dry all stretch'; noteClass = 'note-good'; }
      else { note = summary.rain.maxLabel; if (summary.rain.wetDays >= 2 || summary.rain.high >= 2) { tint = 'tint-warn'; noteClass = 'note-warn'; } }
    } else {
      primary = `≈${summary.rain.wetDaysPerMonth} wet days/mo`;
      note = summary.rain.maxLabel;
      if (summary.rain.wetDaysPerMonth >= 8 || summary.rain.high >= 2) { tint = 'tint-warn'; noteClass = 'note-warn'; }
    }
    tracks.push(renderTrack({ min: 0, max: 15, lowLabel: '0', highLabel: '15', goodMin: 0, goodMax: 0.5, dist: summary.rain, outLowColour: '#1b7a52', outHighColour: '#d94e34', showWhiskers }));
  } else if (metric === 'wind') {
    primary = `${Math.round(summary.wind.center)} km/h`;
    if (summary.wind.high <= windCeil + 2) {
      note = summary.kind === 'forecast' ? 'Light all stretch' : 'Mostly calm';
      noteClass = 'note-good';
    } else {
      note = summary.wind.maxLabel;
      if (summary.wind.center >= windCeil + 4 || summary.wind.high >= windCeil + 12) { tint = 'tint-wind'; noteClass = 'note-wind'; }
    }
    tracks.push(renderTrack({ min: 0, max: 45, lowLabel: '0', highLabel: '45', goodMin: 0, goodMax: windCeil, dist: summary.wind, outLowColour: '#1b7a52', outHighColour: '#d48216', showWhiskers }));
  } else {
    primary = `${Math.round(summary.dew.center)}°`;
    if (summary.dew.high <= dewCeil + 1) {
      note = summary.kind === 'forecast' ? 'Low all stretch' : 'Comfortable';
      noteClass = 'note-good';
    } else {
      note = summary.dew.center >= dewCeil + 4 ? 'Muggy' : summary.dew.maxLabel;
      if (summary.dew.center >= dewCeil + 2 || summary.dew.high >= dewCeil + 4) { tint = 'tint-warn'; noteClass = 'note-warn'; }
    }
    tracks.push(renderTrack({ min: -10, max: 30, lowLabel: '-10°', highLabel: '30°', goodMin: -10, goodMax: dewCeil, dist: summary.dew, outLowColour: '#1b7a52', outHighColour: '#d94e34', showWhiskers }));
  }

  const head = el('div', 'range-cell-head', el('strong', 'range-cell-val', primary), el('span', `range-cell-note ${noteClass}`, note));
  return el('div', `range-cell ${tint}`, head, ...tracks);
}
