// Written by AI on 2026.12.27 by model Gemini 4 Neon.
// Unified 1-to-3 place inspector: clean single-column floating card for one place,
// docked or full-screen aligned comparison table for 2–3 places.
import { bandOf, type InspectedDay, type Period, type PointVerdict, type Taste } from '../engine';
import { bandColour, textOnBand } from '../palette';
import type { Actions } from './actions';
import { countryFlag } from './countries';
import { forecastColumns, renderDiurnalChart, renderThermalLegend, yearColumns } from './diurnalChart';
import { button, closeIcon, el } from './dom';
import {
  MONTH_NAMES,
  MONTH_SHORT,
  datedForecastPeriod,
  daysInPeriod,
  forecastWindow,
  isForecast,
  monthsOfPeriod,
  periodTitle,
  shortDateLabel,
  type ForecastIndex,
} from './periods';
import { RANGE_ROW_SPECS, renderRangeCell, summarizeClimateRange, summarizeForecastRange } from './rangeBars';
import type { Place } from './state';

export type InspectedPlaceView = Readonly<{
  place: Place;
  verdict: PointVerdict | null;
  forecastDays: readonly InspectedDay[] | null;
  yearMonths: readonly (readonly InspectedDay[] | null)[] | null;
  loading: boolean;
}>;

export type InspectorView = Readonly<{
  places: readonly InspectedPlaceView[];
  period: Period;
  forecast: ForecastIndex | null;
  taste: Taste;
  expanded: boolean;
  problem: string | null;
  updating: boolean;
}>;

const expandIcon = '<svg class="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>';
const collapseIcon = '<svg class="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"/></svg>';
const plusIcon = '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

function fallbackForecastBadge(days: readonly InspectedDay[], fStart: number, fEnd: number, period: Period): { meanScore: number; band: string; niceDayCount: number; countedDays: number } | null {
  const slice = days.slice(fStart, fEnd + 1);
  if (!slice.length) return null;
  const scores = slice.map(d => d.score).sort((a, b) => a - b);
  const mid = Math.floor(scores.length / 2);
  const meanScore = scores.length % 2 ? scores[mid] : (scores[mid - 1] + scores[mid]) / 2;
  const niceDayCount = slice.filter(d => d.score >= 55).length;
  return { meanScore, band: bandOf(meanScore), niceDayCount, countedDays: period.kind === 'forecast-day' ? 1 : slice.length };
}

function verdictBadge(
  verdict: PointVerdict | null,
  period: Period,
  forecast: ForecastIndex | null,
  fallbackDays?: readonly InspectedDay[] | null,
  fStart = 0,
  fEnd = 13,
): HTMLElement {
  const wrap = el('div', 'place-verdict');
  const shown = verdict ?? (isForecast(period) && fallbackDays ? fallbackForecastBadge(fallbackDays, fStart, fEnd, period) : null);
  if (!shown) {
    wrap.append(el('span', 'verdict-loading', 'Loading…'));
    return wrap;
  }
  const scoreInt = Math.floor(shown.meanScore);
  const pill = el('span', 'band-pill', `${shown.band} · ${scoreInt}/100`);
  pill.style.background = bandColour(shown.meanScore);
  pill.style.color = textOnBand(shown.meanScore);
  if (period.kind === 'forecast-day') {
    wrap.append(el('strong', 'verdict-count', `${scoreInt}`), el('span', 'verdict-denom', '/100'), pill);
  } else {
    const total = shown.countedDays ?? daysInPeriod(period, forecast);
    wrap.append(
      el('strong', 'verdict-count', `${Math.round(shown.niceDayCount)}`),
      el('span', 'verdict-denom', `of ${total} nice`),
      pill,
    );
  }
  return wrap;
}

function climateMonthOrder(selectedMonths: readonly number[]): readonly number[] {
  const wraps = selectedMonths.includes(12) && selectedMonths.includes(1) && selectedMonths.length < 12;
  if (wraps) return [8, 9, 10, 11, 0, 1, 2, 3, 4, 5, 6, 7];
  return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
}

function buildPlaceDiurnal(
  item: InspectedPlaceView,
  view: InspectorView,
  actions: Actions,
  fStart: number,
  fEnd: number,
  forecastShortLabels: readonly string[],
  monthOrder: readonly number[],
  monthShortOrdered: readonly string[],
  selectedMonthSet: ReadonlySet<number>,
  height: number,
): HTMLElement {
  const forecastMode = isForecast(view.period);
  if (forecastMode) {
    if (!item.forecastDays?.length) return el('div', 'chart-skeleton', 'Loading daily temperatures…');
    // For multi-day sub-ranges (like a 7-day trip), show the selected stretch at full legibility (matching 19-trip-ranges.png).
    const span = fEnd - fStart + 1;
    const zoomToStretch = span >= 3 && span < item.forecastDays.length;
    const visibleDays = zoomToStretch ? item.forecastDays.slice(fStart, fEnd + 1) : item.forecastDays;
    const visibleLabels = zoomToStretch ? forecastShortLabels.slice(fStart, fEnd + 1) : forecastShortLabels;
    const offset = zoomToStretch ? fStart : 0;
    const cols = forecastColumns(visibleDays, visibleLabels, fStart - offset, fEnd - offset);
    return renderDiurnalChart({
      columns: cols,
      height,
      showRainDots: true,
      onSelectColumn: colIdx => {
        if (view.forecast) actions.setPeriod(datedForecastPeriod(view.forecast, colIdx + offset));
      },
    });
  }
  if (!item.yearMonths) return el('div', 'chart-skeleton', 'Loading typical year…');
  const selectedLoaded = [...selectedMonthSet].every(m => Boolean(item.yearMonths?.[m - 1]?.length));
  if (!selectedLoaded) return el('div', 'chart-skeleton', 'Loading typical year…');
  const allLoaded = item.yearMonths.length === 12 && item.yearMonths.every(m => Boolean(m?.length));
  const visibleOrder = allLoaded ? monthOrder : monthOrder.filter(idx => selectedMonthSet.has(idx + 1));
  const visibleLabels = visibleOrder.map(idx => (visibleOrder.length <= 6 ? MONTH_SHORT[idx] : MONTH_SHORT[idx].slice(0, 1)));
  const cols = yearColumns(item.yearMonths, visibleOrder, visibleLabels, selectedMonthSet);
  return renderDiurnalChart({
    columns: cols,
    height,
    showRainDots: false,
    onSelectColumn: colIdx => {
      const month = (visibleOrder[colIdx] + 1) as 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;
      actions.setPeriod({ kind: 'month', month });
    },
  });
}

function rangeFooter(forecastMode: boolean): HTMLElement {
  return el('footer', 'inspector-footer',
    el('span', 'foot-key', el('span', 'foot-good-sw'), 'Good (your taste)'),
    el('span', 'foot-key', el('span', 'foot-bad-sw'), 'Outside taste'),
    el('span', 'foot-key', el('span', 'foot-cut-sw'), 'Your setting'),
    el('span', 'foot-key', el('span', 'foot-dot-sw'), forecastMode ? 'Avg & range' : 'Median & spread (8 regional days/mo)'),
  );
}

export function renderInspector(view: InspectorView, actions: Actions): HTMLElement {
  const count = view.places.length;
  const comparing = count > 1;
  const forecastMode = isForecast(view.period);
  const title = periodTitle(view.period, view.forecast);
  const [fStart, fEnd] = forecastWindow(view.period, view.forecast);
  const selectedMonths = monthsOfPeriod(view.period, view.forecast);
  const selectedMonthSet = new Set<number>(selectedMonths);
  const monthOrder = climateMonthOrder(selectedMonths);
  const monthShortOrdered = monthOrder.map(m => MONTH_SHORT[m].slice(0, 1));
  const forecastShortLabels = view.forecast
    ? Array.from({ length: view.forecast.days }, (_, d) => {
        const dt = new Date(`${view.forecast!.firstDate}T12:00:00`);
        dt.setDate(dt.getDate() + d);
        return String(dt.getDate());
      })
    : Array.from({ length: 14 }, (_, d) => String(d + 1));
  const forecastDateLabels = view.forecast
    ? Array.from({ length: view.forecast.days }, (_, d) => shortDateLabel(view.forecast!, d))
    : Array.from({ length: 14 }, (_, d) => `Day ${d + 1}`);

  // ---------------------------------------------------------------- Single-place floating card (clean, zero wasted left gutter or dead space)
  if (!comparing) {
    const item = view.places[0];
    const flag = countryFlag(item.place);
    const nameText = `${flag ? `${flag} ` : ''}${item.place.name || 'Selected spot'}`;
    const card = el('section', `inspector single-card panel${view.updating ? ' updating' : ''}`);
    card.setAttribute('aria-label', item.place.name || 'Place weather');

    const addBtn = button('inspector-btn add-compare', '', actions.startAddPlace, 'Compare with another place');
    addBtn.innerHTML = `${plusIcon}<span>Compare</span>`;
    const closeBtn = button('icon-button inspector-close', '', actions.clearPlaces, 'Close');
    closeBtn.innerHTML = closeIcon;

    const header = el('header', 'single-card-head',
      el('div', 'single-card-id',
        el('h2', 'place-col-name', nameText),
        el('p', 'place-col-region', [item.place.region, title].filter(Boolean).join(' · ')),
      ),
      el('div', 'inspector-head-actions', addBtn, closeBtn),
    );

    const verdictRow = el('div', 'single-verdict-row', verdictBadge(item.verdict, view.period, view.forecast, item.forecastDays, fStart, fEnd));

    // Full-width Feels like chart with 10:00..21:00 axis directly beside it
    const chartBox = el('div', 'single-diurnal-block',
      el('div', 'single-section-head',
        el('strong', '', 'Feels like · °C'),
        el('span', 'muted', forecastMode ? '14:00 sun · 21:00 walk home' : 'Typical 14:00 · 21:00'),
      ),
      el('div', 'single-diurnal-row',
        el('div', 'diurnal-axis', el('span', '', '10:00'), el('span', '', '14:00'), el('span', '', '18:00'), el('span', '', '21:00')),
        buildPlaceDiurnal(item, view, actions, fStart, fEnd, forecastShortLabels, monthOrder, monthShortOrdered, selectedMonthSet, 86),
      ),
      renderThermalLegend(forecastMode),
    );

    const summary = forecastMode
      ? (item.forecastDays?.length ? summarizeForecastRange(item.forecastDays.slice(fStart, fEnd + 1), forecastDateLabels.slice(fStart, fEnd + 1)) : null)
      : (item.yearMonths && selectedMonths.every(m => Boolean(item.yearMonths?.[m - 1]?.length)) ? summarizeClimateRange(item.yearMonths, selectedMonths, MONTH_NAMES) : null);

    const rows = el('div', 'single-range-list');
    for (const spec of RANGE_ROW_SPECS) {
      const labelBtn = button('single-range-label', '', actions.toggleTaste, `Adjust ${spec.title} taste`);
      const iconWrap = el('span', 'range-row-icon');
      iconWrap.innerHTML = spec.icon;
      labelBtn.append(iconWrap, el('div', 'range-row-text', el('strong', '', spec.title), el('span', 'range-row-sub', spec.subtitle(view.taste))));
      const cell = summary ? renderRangeCell(spec.id, summary, view.taste) : el('div', 'range-cell loading', el('div', 'range-skeleton'));
      rows.append(el('div', 'single-range-item', labelBtn, cell));
    }

    const body = el('div', 'inspector-scroll',
      view.problem ? el('p', 'inspector-problem', view.problem) : null,
      verdictRow,
      chartBox,
      rows,
    );
    card.append(header, body, rangeFooter(forecastMode));
    return card;
  }

  // ---------------------------------------------------------------- Multi-place comparison (docked beside map OR expanded full-screen)
  const panel = el('section', `inspector panel comparing${view.expanded ? ' expanded' : ''}${view.updating ? ' updating' : ''}`);
  panel.setAttribute('aria-label', 'Place comparison');

  const headLeft = el('div', 'inspector-head-left',
    el('span', 'inspector-kicker', `Comparing ${count} places`),
    el('span', 'inspector-period', title),
  );
  const headActions = el('div', 'inspector-head-actions');
  if (count < 3) {
    const addBtn = button('inspector-btn add-compare', '', actions.startAddPlace, 'Add a third place');
    addBtn.innerHTML = `${plusIcon}<span>Add</span>`;
    headActions.append(addBtn);
  }
  const expBtn = button('inspector-btn expand-toggle', '', () => actions.setExpanded(!view.expanded), view.expanded ? 'Collapse beside map' : 'Expand full screen');
  expBtn.innerHTML = `${view.expanded ? collapseIcon : expandIcon}<span>${view.expanded ? 'Collapse' : 'Expand'}</span>`;
  headActions.append(expBtn);
  const closeAll = button('icon-button inspector-close', '', actions.clearPlaces, 'Close');
  closeAll.innerHTML = closeIcon;
  headActions.append(closeAll);
  panel.append(el('header', 'inspector-header', headLeft, headActions));

  if (view.problem) panel.append(el('p', 'inspector-problem', view.problem));

  const grid = el('div', `inspector-grid cols-${count}`);
  const gridWrap = el('div', 'inspector-scroll', grid);

  grid.append(el('div', 'grid-label-cell corner-cell',
    el('span', 'corner-title', forecastMode ? 'Forecast' : 'Typical year'),
    el('span', 'corner-sub', forecastMode
      ? `${daysInPeriod(view.period, view.forecast)} ${daysInPeriod(view.period, view.forecast) === 1 ? 'day' : 'days'} · ECMWF`
      : 'Town nice days · regional spread'),
  ));

  view.places.forEach((item, idx) => {
    const flag = countryFlag(item.place);
    const nameText = `${flag ? `${flag} ` : ''}${item.place.name || 'Selected spot'}`;
    const removeBtn = button('place-remove', '', () => actions.removePlace(idx), `Remove ${item.place.name}`);
    removeBtn.innerHTML = closeIcon;
    grid.append(el('div', 'place-col-head',
      el('div', 'place-col-top',
        el('div', 'place-col-id',
          el('h2', 'place-col-name', nameText),
          item.place.region ? el('p', 'place-col-region', item.place.region) : null,
        ),
        removeBtn,
      ),
      verdictBadge(item.verdict, view.period, view.forecast, item.forecastDays, fStart, fEnd),
    ));
  });

  grid.append(el('div', 'grid-label-cell diurnal-label-cell',
    el('div', 'diurnal-label-head', el('strong', '', 'Feels like · °C'), el('span', 'muted', '14:00 · 21:00')),
    el('div', 'diurnal-axis', el('span', '', '10:00'), el('span', '', '14:00'), el('span', '', '18:00'), el('span', '', '21:00')),
  ));

  for (const item of view.places) {
    grid.append(el('div', 'diurnal-cell', buildPlaceDiurnal(item, view, actions, fStart, fEnd, forecastShortLabels, monthOrder, monthShortOrdered, selectedMonthSet, 82)));
  }

  grid.append(el('div', 'grid-label-cell thermal-legend-spacer'), el('div', 'thermal-legend-row', renderThermalLegend(forecastMode)));

  const summaries = view.places.map(item => {
    if (forecastMode) {
      if (!item.forecastDays?.length) return null;
      const slice = item.forecastDays.slice(fStart, fEnd + 1);
      return slice.length ? summarizeForecastRange(slice, forecastDateLabels.slice(fStart, fEnd + 1)) : null;
    }
    if (!item.yearMonths || !selectedMonths.every(m => Boolean(item.yearMonths?.[m - 1]?.length))) return null;
    return summarizeClimateRange(item.yearMonths, selectedMonths, MONTH_NAMES);
  });

  for (const spec of RANGE_ROW_SPECS) {
    const labelBtn = button('range-row-label', '', actions.toggleTaste, `Adjust ${spec.title} taste`);
    const iconWrap = el('span', 'range-row-icon');
    iconWrap.innerHTML = spec.icon;
    labelBtn.append(iconWrap, el('div', 'range-row-text', el('strong', '', spec.title), el('span', 'range-row-sub', spec.subtitle(view.taste))));
    grid.append(el('div', 'grid-label-cell range-label-cell', labelBtn));
    summaries.forEach(summary => {
      grid.append(summary ? renderRangeCell(spec.id, summary, view.taste) : el('div', 'range-cell loading', el('div', 'range-skeleton')));
    });
  }

  panel.append(gridWrap, rangeFooter(forecastMode));
  return panel;
}
