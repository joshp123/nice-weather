// Written by AI on 2026.12.27 by model Gemini 4 Neon.
// Persistent bottom Time Rail: 14-day forecast or Typical Year with presets, drag-to-range selection,
// and stacked coloured score strips for up to three pinned places.
import type { Month, Period } from '../engine';
import { bandColour } from '../palette';
import type { Actions } from './actions';
import { button, el } from './dom';
import {
  MONTH_SHORT,
  datedForecastPeriod,
  datedForecastRange,
  daysInPeriod,
  forecastDate,
  forecastWindow,
  isForecast,
  monthsOfPeriod,
  periodTitle,
  type ForecastIndex,
} from './periods';

export type RailPlaceStrip = Readonly<{
  label: string;
  scores: readonly number[]; // length 14 in forecast mode, 12 in climate mode
}>;

export type TimeRailView = Readonly<{
  period: Period;
  forecast: ForecastIndex | null;
  note?: Readonly<{ text: string; warning: boolean }> | null;
  homeLatitude?: number;
  strips: readonly RailPlaceStrip[];
}>;

export function renderTimeRail(view: TimeRailView, actions: Actions): HTMLElement {
  const forecastMode = isForecast(view.period);
  const rail = el('div', 'time-rail-inner');

  // --- Left controls: Mode toggle, selected range readout, presets ---
  const modeSeg = el('div', 'segmented rail-mode');
  modeSeg.setAttribute('role', 'radiogroup');
  modeSeg.setAttribute('aria-label', 'Time scale');
  const forecastBtn = button(forecastMode ? 'selected' : '', '14 days', () => {
    if (!forecastMode) actions.setPeriod({ kind: 'forecast' });
  });
  forecastBtn.setAttribute('role', 'radio');
  forecastBtn.setAttribute('aria-checked', String(forecastMode));

  const southern = (view.homeLatitude ?? 1) < 0;
  const winterPreset: Period = southern ? { kind: 'season', season: 'Jun-Aug' } : { kind: 'months', startMonth: 11, endMonth: 3 };
  const yearBtn = button(!forecastMode ? 'selected' : '', 'Typical year', () => {
    if (forecastMode) actions.setPeriod(winterPreset);
  });
  yearBtn.setAttribute('role', 'radio');
  yearBtn.setAttribute('aria-checked', String(!forecastMode));
  modeSeg.append(forecastBtn, yearBtn);

  const presets = el('div', 'rail-presets');
  const addPreset = (text: string, active: boolean, onClick: () => void) => {
    const b = button(`rail-preset${active ? ' selected' : ''}`, text, onClick);
    b.setAttribute('aria-pressed', String(active));
    presets.append(b);
  };

  if (forecastMode) {
    const total = view.forecast?.days ?? 14;
    const [fStart, fEnd] = forecastWindow(view.period, view.forecast);
    const span = fEnd - fStart + 1;
    addPreset('1d', span === 1, () => actions.setPeriod(view.forecast ? datedForecastPeriod(view.forecast, fStart) : { kind: 'forecast-day', day: fStart }));
    addPreset('7d', span === 7, () => {
      const start = Math.min(fStart, Math.max(0, total - 7));
      actions.setPeriod(view.forecast ? datedForecastRange(view.forecast, start, Math.min(total - 1, start + 6)) : { kind: 'forecast-days', firstDay: start, lastDay: start + 6 });
    });
    addPreset(`${total}d`, view.period.kind === 'forecast', () => actions.setPeriod({ kind: 'forecast' }));
  } else {
    const months = monthsOfPeriod(view.period, view.forecast);
    const isWinter = southern
      ? months.length === 3 && months[0] === 6 && months[2] === 8
      : months.length === 5 && months[0] === 11 && months[4] === 3;
    addPreset(southern ? 'Jun–Aug' : 'Nov–Mar', isWinter, () => actions.setPeriod(winterPreset));
    addPreset('Year', view.period.kind === 'year', () => actions.setPeriod({ kind: 'year' }));
  }

  const rangeLabel = el('span', 'rail-range-label', `${periodTitle(view.period, view.forecast)} · ${daysInPeriod(view.period, view.forecast)}d`);
  const leftControls = el('div', 'rail-left',
    el('div', 'rail-top-row', modeSeg, presets),
    el('div', 'rail-meta-row',
      rangeLabel,
      view.note ? el('span', `rail-note${view.note.warning ? ' warning' : ''}`, view.note.text) : null,
    ),
  );

  // --- Centre interactive timeline track (14 days or 12 months) ---
  const trackWrap = el('div', 'rail-track-wrap');
  const count = forecastMode ? (view.forecast?.days ?? 14) : 12;
  const grid = el('div', `rail-cells ${forecastMode ? 'days' : 'months'}`);
  grid.style.gridTemplateColumns = `repeat(${count}, minmax(0, 1fr))`;

  // Pointer drag state for selecting ranges directly on the rail
  let dragStartIdx: number | null = null;
  let dragCurrentIdx: number | null = null;

  const commitRange = (a: number, b: number) => {
    if (forecastMode) {
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      if (view.forecast) actions.setPeriod(datedForecastRange(view.forecast, lo, hi));
      else actions.setPeriod(lo === hi ? { kind: 'forecast-day', day: lo } : { kind: 'forecast-days', firstDay: lo, lastDay: hi });
    } else {
      const mA = (a + 1) as Month;
      const mB = (b + 1) as Month;
      if (a === b) {
        // Clicking a second month when one month is selected extends to a stretch (allows wrapping e.g. Nov → Mar)
        if (view.period.kind === 'month' && view.period.month !== mA) {
          actions.setPeriod({ kind: 'months', startMonth: view.period.month, endMonth: mA });
        } else {
          actions.setPeriod({ kind: 'month', month: mA });
        }
      } else {
        actions.setPeriod({ kind: 'months', startMonth: mA, endMonth: mB });
      }
    }
  };

  const indexFromPointer = (clientX: number): number => {
    const rect = grid.getBoundingClientRect();
    const frac = (clientX - rect.left) / Math.max(1, rect.width);
    return Math.max(0, Math.min(count - 1, Math.floor(frac * count)));
  };

  const selectedSet = new Set<number>();
  if (forecastMode) {
    const [s, e] = forecastWindow(view.period, view.forecast);
    for (let i = s; i <= e; i++) selectedSet.add(i);
  } else {
    for (const m of monthsOfPeriod(view.period, view.forecast)) selectedSet.add(m - 1);
  }

  const cells: HTMLElement[] = [];
  for (let i = 0; i < count; i++) {
    const selected = selectedSet.has(i);
    let topText = '';
    let subText = '';
    if (forecastMode) {
      if (view.forecast) {
        const dt = forecastDate(view.forecast, i);
        topText = dt.toLocaleDateString('en-GB', { weekday: 'short' }).slice(0, 2);
        subText = String(dt.getDate());
      } else {
        topText = 'D';
        subText = String(i + 1);
      }
    } else {
      topText = MONTH_SHORT[i];
    }

    const bars = el('div', 'rail-bars');
    const stripsToDraw = view.strips.slice(0, 3);
    if (stripsToDraw.length > 0) {
      for (const strip of stripsToDraw) {
        const score = strip.scores[i];
        const bar = el('span', 'rail-score-bar');
        bar.style.background = Number.isFinite(score) ? bandColour(score) : 'var(--border)';
        bars.append(bar);
      }
    } else {
      bars.append(el('span', 'rail-score-bar empty'));
    }

    const labelEl = forecastMode
      ? el('div', 'rail-cell-label', el('span', 'rail-wk', topText), subText ? el('b', 'rail-day', subText) : null)
      : el('div', 'rail-cell-label',
          el('span', 'rail-month-full', MONTH_SHORT[i]),
          el('span', 'rail-month-short', MONTH_SHORT[i].slice(0, 1)),
        );

    const cell = el('div', `rail-cell${selected ? ' selected' : ''}`,
      labelEl,
      bars,
    );
    cell.dataset.index = String(i);
    cell.setAttribute('role', 'button');
    cell.setAttribute('tabindex', '0');
    cell.setAttribute('aria-pressed', String(selected));
    cell.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); commitRange(i, i); }
    };
    cells.push(cell);
    grid.append(cell);
  }

  const paintDragPreview = () => {
    if (dragStartIdx === null || dragCurrentIdx === null) return;
    const lo = Math.min(dragStartIdx, dragCurrentIdx);
    const hi = Math.max(dragStartIdx, dragCurrentIdx);
    cells.forEach((cell, idx) => {
      cell.classList.toggle('drag-preview', idx >= lo && idx <= hi);
    });
  };

  grid.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    grid.setPointerCapture(event.pointerId);
    dragStartIdx = indexFromPointer(event.clientX);
    dragCurrentIdx = dragStartIdx;
    paintDragPreview();
  });
  grid.addEventListener('pointermove', event => {
    if (dragStartIdx === null) return;
    const next = indexFromPointer(event.clientX);
    if (next !== dragCurrentIdx) {
      dragCurrentIdx = next;
      paintDragPreview();
    }
  });
  const finishDrag = () => {
    if (dragStartIdx === null || dragCurrentIdx === null) return;
    const start = dragStartIdx;
    const end = dragCurrentIdx;
    dragStartIdx = null;
    dragCurrentIdx = null;
    cells.forEach(c => c.classList.remove('drag-preview'));
    commitRange(start, end);
  };
  grid.addEventListener('pointerup', finishDrag);
  grid.addEventListener('pointercancel', () => {
    dragStartIdx = null;
    dragCurrentIdx = null;
    cells.forEach(c => c.classList.remove('drag-preview'));
  });

  // Strip initials at left of the track when comparing 2–3 places
  if (view.strips.length > 1) {
    const namesCol = el('div', 'rail-strip-names',
      el('span', 'rail-strip-spacer', ''),
      ...view.strips.slice(0, 3).map(s => el('span', 'rail-strip-tag', s.label)),
    );
    trackWrap.append(namesCol);
  }
  trackWrap.append(grid);

  // Subtle legal/method links tucked at the far right
  const method = el('a', 'small-link', 'Method'); method.href = '/method';
  const osm = el('a', 'small-link', '© OSM'); osm.href = 'https://www.openstreetmap.org/copyright';
  const links = el('nav', 'rail-links', method, osm);

  rail.append(leftControls, trackWrap, links);
  return rail;
}
