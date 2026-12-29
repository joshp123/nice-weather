// Written by AI on 2026.12.27 by model Gemini 4 Neon.
// Shared fixed-scale range bars with strict green (good) vs red (outside taste) grammar,
// using identical month medians as the diurnal chart so every figure agrees across the card.
import type { InspectedDay, Taste } from '../engine';
import { medianOf } from './diurnalChart';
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
  { id: 'rain', title: 'Rain', subtitle: () => 'Dry < 0.5 mm', icon: ICONS.rain },
  { id: 'wind', title: 'Wind', subtitle: t => `Calm ≤ ${Math.round(15 + t.windShift)} km/h`, icon: ICONS.wind },
  { id: 'humidity', title: 'Dew point', subtitle: t => `Dry ≤ ${Math.round(16 + t.humidityShift)}°`, icon: ICONS.humidity },
];

export type Distribution = Readonly<{
  center: number;
  low: number;
  q25: number;
  q75: number;
  high: number;
}>;

export type PlaceRangeSummary = Readonly<{
  kind: 'forecast' | 'climate';
  dayCount: number;
  monthCount: number;
  sun: Distribution & Readonly<{ minVal: number; minLabel: string }>;
  shade: Distribution & Readonly<{ maxVal: number; maxLabel: string }>;
  walk: Distribution & Readonly<{ minVal: number; minLabel: string; maxVal: number; maxLabel: string }>;
  rain: Distribution & Readonly<{ wetDays: number; wetDaysPerMonth: number; maxVal: number; maxLabel: string }>;
  wind: Distribution & Readonly<{ maxVal: number; maxLabel: string }>;
  dew: Distribution & Readonly<{ maxVal: number; maxLabel: string }>;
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
    sun: { ...summarizeValues(days.map(d => d.feelsInSunAt14C), false), minVal: sunMin.val, minLabel: `${Math.round(sunMin.val)}° · ${sunMin.label}` },
    shade: { ...summarizeValues(days.map(d => d.feelsInShadeAt15C), false), maxVal: shadeMax.val, maxLabel: `${Math.round(shadeMax.val)}° · ${shadeMax.label}` },
    walk: { ...summarizeValues(days.map(d => d.feelsInShadeAt21C), false), minVal: walkMin.val, minLabel: `${Math.round(walkMin.val)}° · ${walkMin.label}`, maxVal: walkMax.val, maxLabel: `${Math.round(walkMax.val)}° · ${walkMax.label}` },
    rain: { ...summarizeValues(days.map(d => d.rainMm), false), wetDays, wetDaysPerMonth: 0, maxVal: rainMax.val, maxLabel: `${rainMax.val.toFixed(1)} mm · ${rainMax.label}` },
    wind: { ...summarizeValues(days.map(d => d.windKmh), false), maxVal: windMax.val, maxLabel: `${Math.round(windMax.val)} km/h · ${windMax.label}` },
    dew: { ...summarizeValues(days.map(d => d.dewPointC), false), maxVal: dewMax.val, maxLabel: `${Math.round(dewMax.val)}° · ${dewMax.label}` },
  };
}

export function summarizeClimateRange(months: readonly (readonly InspectedDay[] | null)[], selectedMonthNumbers: readonly number[], monthNames: readonly string[]): PlaceRangeSummary {
  const flat: InspectedDay[] = [];
  // Use the exact same per-month median as the diurnal chart so chart labels and row extremes always match.
  const monthStats = selectedMonthNumbers.map(m => {
    const sample = months[m - 1] ?? [];
    flat.push(...sample);
    const rainMean = sample.length ? sample.reduce((s, d) => s + d.rainMm, 0) / sample.length : 0;
    return {
      name: monthNames[m - 1] ?? '',
      sun: medianOf(sample.map(d => d.feelsInSunAt14C)),
      shade: medianOf(sample.map(d => d.feelsInShadeAt15C)),
      walk: medianOf(sample.map(d => d.feelsInShadeAt21C)),
      rain: rainMean,
      wind: medianOf(sample.map(d => d.windKmh)),
      dew: medianOf(sample.map(d => d.dewPointC)),
      wetShare: sample.length ? sample.filter(d => d.rainMm >= 0.5).length / sample.length : 0,
    };
  });
  const pickMonth = (fn: (m: typeof monthStats[number]) => number, mode: 'min' | 'max') => {
    let best = monthStats[0];
    for (const m of monthStats) if (mode === 'min' ? fn(m) < fn(best) : fn(m) > fn(best)) best = m;
    return best;
  };
  const coolSun = pickMonth(m => m.sun, 'min');
  const hotShade = pickMonth(m => m.shade, 'max');
  const coolWalk = pickMonth(m => m.walk, 'min');
  const hotWalk = pickMonth(m => m.walk, 'max');
  const wetMonth = pickMonth(m => m.rain, 'max');
  const windyMonth = pickMonth(m => m.wind, 'max');
  const humidMonth = pickMonth(m => m.dew, 'max');
  const avgWetShare = monthStats.reduce((s, m) => s + m.wetShare, 0) / Math.max(1, monthStats.length);

  return {
    kind: 'climate',
    dayCount: flat.length,
    monthCount: selectedMonthNumbers.length,
    sun: { ...summarizeValues(flat.map(d => d.feelsInSunAt14C), true), minVal: coolSun.sun, minLabel: `${Math.round(coolSun.sun)}° · ${coolSun.name}` },
    shade: { ...summarizeValues(flat.map(d => d.feelsInShadeAt15C), true), maxVal: hotShade.shade, maxLabel: `${Math.round(hotShade.shade)}° · ${hotShade.name}` },
    walk: { ...summarizeValues(flat.map(d => d.feelsInShadeAt21C), true), minVal: coolWalk.walk, minLabel: `${Math.round(coolWalk.walk)}° · ${coolWalk.name}`, maxVal: hotWalk.walk, maxLabel: `${Math.round(hotWalk.walk)}° · ${hotWalk.name}` },
    rain: { ...summarizeValues(flat.map(d => d.rainMm), true), wetDays: Math.round(avgWetShare * 30.4 * selectedMonthNumbers.length), wetDaysPerMonth: Math.round(avgWetShare * 30.4), maxVal: wetMonth.rain, maxLabel: `${wetMonth.rain.toFixed(1)} mm/d · ${wetMonth.name}` },
    wind: { ...summarizeValues(flat.map(d => d.windKmh), true), maxVal: windyMonth.wind, maxLabel: `${Math.round(windyMonth.wind)} km/h · ${windyMonth.name}` },
    dew: { ...summarizeValues(flat.map(d => d.dewPointC), true), maxVal: humidMonth.dew, maxLabel: `${Math.round(humidMonth.dew)}° · ${humidMonth.name}` },
  };
}

const GOOD_COLOUR = '#1a8458';
const BAD_COLOUR = '#d94b38';

type TrackOptions = Readonly<{
  tag?: string;
  min: number;
  max: number;
  lowLabel: string;
  highLabel: string;
  goodMin: number;
  goodMax: number;
  dist: Distribution;
  showWhiskers: boolean;
}>;

function renderTrack(opts: TrackOptions): HTMLElement {
  const { tag, min, max, lowLabel, highLabel, goodMin, goodMax, dist, showWhiskers } = opts;
  const pct = (v: number) => Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100));
  const row = el('div', 'range-track-row');
  if (tag) row.append(el('span', 'range-tag', tag));

  const track = el('div', 'range-track');

  const zone = el('div', 'range-zone');
  const zL = pct(goodMin), zR = pct(goodMax);
  zone.style.left = `${zL}%`;
  zone.style.width = `${Math.max(1, zR - zL)}%`;
  track.append(zone);

  for (const edge of [goodMin, goodMax]) {
    if (edge > min + 0.01 && edge < max - 0.01) {
      const tick = el('div', 'range-cutoff');
      tick.style.left = `${pct(edge)}%`;
      track.append(tick);
    }
  }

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
    addSegment(cLo, Math.min(cHi, goodMin), className, BAD_COLOUR);
    addSegment(Math.max(cLo, goodMin), Math.min(cHi, goodMax), className, GOOD_COLOUR);
    addSegment(Math.max(cLo, goodMax), cHi, className, BAD_COLOUR);
  };

  if (showWhiskers && dist.high > dist.low + 0.05) {
    splitAndDraw(dist.low, dist.high, 'range-whisker');
    for (const end of [dist.low, dist.high]) {
      const cap = el('div', 'range-cap');
      cap.style.left = `${pct(end)}%`;
      cap.style.background = end >= goodMin && end <= goodMax ? GOOD_COLOUR : BAD_COLOUR;
      track.append(cap);
    }
  }

  if (dist.q75 > dist.q25 + 0.05) {
    splitAndDraw(dist.q25, dist.q75, 'range-capsule');
  }

  const dotInside = dist.center >= goodMin && dist.center <= goodMax;
  const dot = el('div', `range-dot${dotInside ? ' good' : ' bad'}`);
  dot.style.left = `${pct(dist.center)}%`;
  track.append(dot);

  row.append(el('span', 'range-end', lowLabel), track, el('span', 'range-end', highLabel));
  return row;
}

/** Renders one city's cell for a metric row: verdict reflects the actual period typical value against your setting. */
export function renderRangeCell(metric: RangeMetricId, summary: PlaceRangeSummary, taste: Taste): HTMLElement {
  const warmFloor = 23 + taste.warmShift;
  const heatCeil = 28 - taste.heatShift;
  const eveFloor = 19 + taste.eveningShift;
  const windCeil = 15 + taste.windShift;
  const dewCeil = 16 + taste.humidityShift;
  const showWhiskers = summary.kind === 'climate';

  let primary = '';
  let verdict = '';
  let tone: 'good' | 'neutral' | 'bad' = 'good';
  const tracks: HTMLElement[] = [];

  if (metric === 'sunShade') {
    primary = `${Math.round(summary.sun.center)}° / ${Math.round(summary.shade.center)}°`;
    if (summary.shade.center > heatCeil || summary.shade.maxVal > heatCeil + 3) {
      verdict = `Too hot · ${summary.shade.maxLabel}`;
      tone = 'bad';
    } else if (summary.sun.center < warmFloor - 1) {
      verdict = `Too cool · ${summary.sun.minLabel}`;
      tone = 'bad';
    } else if (summary.sun.minVal < warmFloor - 1) {
      verdict = `Coolest ${summary.sun.minLabel}`;
      tone = 'neutral';
    } else {
      verdict = 'Warm';
      tone = 'good';
    }
    tracks.push(
      renderTrack({ tag: 'Sun', min: -10, max: 45, lowLabel: '-10°', highLabel: '45°', goodMin: warmFloor, goodMax: 45, dist: summary.sun, showWhiskers }),
      renderTrack({ tag: 'Shade', min: -10, max: 45, lowLabel: '-10°', highLabel: '45°', goodMin: -10, goodMax: heatCeil, dist: summary.shade, showWhiskers }),
    );
  } else if (metric === 'walkHome') {
    primary = `${Math.round(summary.walk.center)}°`;
    if (summary.walk.center > heatCeil) {
      verdict = `Too warm · ${summary.walk.maxLabel}`;
      tone = 'bad';
    } else if (summary.walk.center < eveFloor - 2) {
      verdict = `Too cool · ${summary.walk.minLabel}`;
      tone = 'bad';
    } else if (summary.walk.center < eveFloor || summary.walk.minVal < eveFloor - 3) {
      verdict = `Coolest ${summary.walk.minLabel}`;
      tone = 'neutral';
    } else {
      verdict = 'Pleasant';
      tone = 'good';
    }
    tracks.push(renderTrack({ min: -10, max: 35, lowLabel: '-10°', highLabel: '35°', goodMin: eveFloor, goodMax: heatCeil, dist: summary.walk, showWhiskers }));
  } else if (metric === 'rain') {
    if (summary.kind === 'forecast') {
      primary = summary.rain.wetDays === 0 ? '0 wet days' : summary.rain.wetDays === 1 ? '1 wet day' : `${summary.rain.wetDays} wet days`;
      if (summary.rain.wetDays === 0) {
        verdict = 'Dry';
        tone = 'good';
      } else if (summary.rain.wetDays >= 2 || summary.rain.maxVal >= 2.5) {
        verdict = `Wet · ${summary.rain.maxLabel}`;
        tone = 'bad';
      } else {
        verdict = `Light · ${summary.rain.maxLabel}`;
        tone = 'neutral';
      }
    } else {
      primary = `≈${summary.rain.wetDaysPerMonth} wet days/mo`;
      if (summary.rain.wetDaysPerMonth <= 4) {
        verdict = 'Mostly dry';
        tone = 'good';
      } else if (summary.rain.wetDaysPerMonth <= 7) {
        verdict = `Some rain · ${summary.rain.maxLabel}`;
        tone = 'neutral';
      } else {
        verdict = `Wet · ${summary.rain.maxLabel}`;
        tone = 'bad';
      }
    }
    tracks.push(renderTrack({ min: 0, max: 15, lowLabel: '0', highLabel: '15', goodMin: 0, goodMax: 0.5, dist: summary.rain, showWhiskers }));
  } else if (metric === 'wind') {
    primary = `${Math.round(summary.wind.center)} km/h`;
    if (summary.wind.center > windCeil + 1) {
      verdict = `Windy · ${summary.wind.maxLabel}`;
      tone = 'bad';
    } else if (summary.wind.maxVal > windCeil + 4) {
      verdict = `Up to ${summary.wind.maxLabel}`;
      tone = 'neutral';
    } else {
      verdict = 'Calm';
      tone = 'good';
    }
    tracks.push(renderTrack({ min: 0, max: 45, lowLabel: '0', highLabel: '45', goodMin: 0, goodMax: windCeil, dist: summary.wind, showWhiskers }));
  } else {
    primary = `${Math.round(summary.dew.center)}°`;
    if (summary.dew.center > dewCeil + 1) {
      verdict = summary.dew.center >= dewCeil + 4 ? 'Muggy' : `Humid · ${summary.dew.maxLabel}`;
      tone = 'bad';
    } else if (summary.dew.maxVal > dewCeil + 2) {
      verdict = `Up to ${summary.dew.maxLabel}`;
      tone = 'neutral';
    } else {
      verdict = 'Comfortable';
      tone = 'good';
    }
    tracks.push(renderTrack({ min: -10, max: 30, lowLabel: '-10°', highLabel: '30°', goodMin: -10, goodMax: dewCeil, dist: summary.dew, showWhiskers }));
  }

  const head = el('div', 'range-cell-head',
    el('strong', 'range-cell-val', primary),
    el('span', `range-cell-note note-${tone}`, verdict),
  );
  return el('div', `range-cell${tone === 'bad' ? ' tint-bad' : ''}`, head, ...tracks);
}
