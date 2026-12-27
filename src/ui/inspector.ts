// Written by AI on 2026.12.27 by model Gemini 4 Neon.
// Unified 1-to-3 place inspector: works docked beside the live map or expanded full-screen.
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
  yearMonths: readonly (readonly InspectedDay[])[] | null;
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
  const pill = el('span', 'band-pill', shown.band);
  pill.style.background = bandColour(shown.meanScore);
  pill.style.color = textOnBand(shown.meanScore);
  if (period.kind === 'forecast-day') {
    wrap.append(
      el('strong', 'verdict-count', `${Math.floor(shown.meanScore)}`),
      el('span', 'verdict-denom', '/100'),
      pill,
    );
  } else {
    const total = shown.countedDays ?? daysInPeriod(period, forecast);
    wrap.append(
      el('strong', 'verdict-count', `${Math.round(shown.niceDayCount)}`),
      el('span', 'verdict-denom', `/${total} nice`),
      pill,
    );
  }
  return wrap;
}

/** Month display order: centre November–March stretches nicely when a winter range crosses New Year. */
function climateMonthOrder(selectedMonths: readonly number[]): readonly number[] {
  const wraps = selectedMonths.includes(12) && selectedMonths.includes(1) && selectedMonths.length < 12;
  if (wraps) return [8, 9, 10, 11, 0, 1, 2, 3, 4, 5, 6, 7]; // Sep..Aug so Nov–Mar sits together
  return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
}

export function renderInspector(view: InspectorView, actions: Actions): HTMLElement {
  const count = view.places.length;
  const comparing = count > 1;
  const forecastMode = isForecast(view.period);
  const title = periodTitle(view.period, view.forecast);

  const panel = el('section', `inspector panel${comparing ? ' comparing' : ' single'}${view.expanded ? ' expanded' : ''}${view.updating ? ' updating' : ''}`);
  panel.setAttribute('aria-label', comparing ? 'Place comparison' : view.places[0]?.place.name || 'Place weather');

  // Top bar of the inspector
  const headLeft = el('div', 'inspector-head-left',
    el('span', 'inspector-kicker', comparing ? `Comparing ${count} places` : 'Selected place'),
    el('span', 'inspector-period', title),
  );
  const headActions = el('div', 'inspector-head-actions');
  if (count < 3) {
    const addBtn = button('inspector-btn add-compare', '', actions.startAddPlace, comparing ? 'Add a third place' : 'Compare with another place');
    addBtn.innerHTML = `${plusIcon}<span>${comparing ? 'Add' : 'Compare'}</span>`;
    headActions.append(addBtn);
  }
  if (comparing) {
    const expBtn = button('inspector-btn expand-toggle', '', () => actions.setExpanded(!view.expanded), view.expanded ? 'Collapse beside map' : 'Expand full screen');
    expBtn.innerHTML = `${view.expanded ? collapseIcon : expandIcon}<span>${view.expanded ? 'Collapse' : 'Expand'}</span>`;
    headActions.append(expBtn);
  }
  const closeAll = button('icon-button inspector-close', '', actions.clearPlaces, 'Close');
  closeAll.innerHTML = closeIcon;
  headActions.append(closeAll);
  panel.append(el('header', 'inspector-header', headLeft, headActions));

  if (view.problem) {
    panel.append(el('p', 'inspector-problem', view.problem));
  }

  // Unified grid: 1 label column + 1..3 place columns
  const grid = el('div', `inspector-grid cols-${count}`);
  const gridWrap = el('div', 'inspector-scroll', grid);

  // --- Row 1: Place headers ---
  const cornerLabel = el('div', 'grid-label-cell corner-cell',
    el('span', 'corner-title', forecastMode ? 'Forecast' : 'Typical year'),
    el('span', 'corner-sub', forecastMode
      ? `${daysInPeriod(view.period, view.forecast)} ${daysInPeriod(view.period, view.forecast) === 1 ? 'day' : 'days'} · ECMWF`
      : 'Town nice days · regional spread'),
  );
  grid.append(cornerLabel);

  const [fStart, fEnd] = forecastWindow(view.period, view.forecast);

  view.places.forEach((item, idx) => {
    const flag = countryFlag(item.place);
    const nameText = `${flag ? `${flag} ` : ''}${item.place.name || 'Selected spot'}`;
    const removeBtn = comparing
      ? button('place-remove', '', () => actions.removePlace(idx), `Remove ${item.place.name}`)
      : null;
    if (removeBtn) removeBtn.innerHTML = closeIcon;
    const placeHead = el('div', 'place-col-head',
      el('div', 'place-col-top',
        el('div', 'place-col-id',
          el('h2', 'place-col-name', nameText),
          item.place.region ? el('p', 'place-col-region', item.place.region) : null,
        ),
        removeBtn,
      ),
      verdictBadge(item.verdict, view.period, view.forecast, item.forecastDays, fStart, fEnd),
    );
    grid.append(placeHead);
  });

  // --- Row 2: Diurnal 10:00–21:00 comfort contour ---
  const hourAxis = el('div', 'diurnal-axis',
    el('span', '', '10:00'),
    el('span', '', '14:00'),
    el('span', '', '18:00'),
    el('span', '', '21:00'),
  );
  grid.append(el('div', 'grid-label-cell diurnal-label-cell',
    el('div', 'diurnal-label-head', el('strong', '', 'Daytime feel'), el('span', 'muted', 'Sun 14:00 · 21:00')),
    hourAxis,
  ));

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

  for (const item of view.places) {
    const cell = el('div', 'diurnal-cell');
    if (forecastMode) {
      if (item.forecastDays && item.forecastDays.length > 0) {
        const cols = forecastColumns(item.forecastDays, forecastShortLabels, fStart, fEnd);
        cell.append(renderDiurnalChart({
          columns: cols,
          height: 80,
          showRainDots: true,
          onSelectColumn: dayIdx => {
            if (view.forecast) actions.setPeriod(datedForecastPeriod(view.forecast, dayIdx));
          },
        }));
      } else {
        cell.append(el('div', 'chart-skeleton', 'Loading daily temperatures…'));
      }
    } else {
      if (item.yearMonths && item.yearMonths.length === 12) {
        const cols = yearColumns(item.yearMonths, monthOrder, monthShortOrdered, selectedMonthSet);
        cell.append(renderDiurnalChart({
          columns: cols,
          height: 80,
          showRainDots: false,
          onSelectColumn: colIdx => {
            const month = (monthOrder[colIdx] + 1) as 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;
            actions.setPeriod({ kind: 'month', month });
          },
        }));
      } else {
        cell.append(el('div', 'chart-skeleton', 'Loading typical year…'));
      }
    }
    grid.append(cell);
  }

  // Thermal key spanning all place columns
  const legendSpan = el('div', 'thermal-legend-row', renderThermalLegend(forecastMode));
  grid.append(el('div', 'grid-label-cell thermal-legend-spacer'), legendSpan);

  // --- Rows 3–7: Five fixed-scale range rows ---
  const summaries = view.places.map(item => {
    if (forecastMode) {
      if (!item.forecastDays?.length) return null;
      const slice = item.forecastDays.slice(fStart, fEnd + 1);
      const sliceLabels = forecastDateLabels.slice(fStart, fEnd + 1);
      return slice.length ? summarizeForecastRange(slice, sliceLabels) : null;
    }
    if (!item.yearMonths || item.yearMonths.length !== 12) return null;
    return summarizeClimateRange(item.yearMonths, selectedMonths, MONTH_NAMES);
  });

  for (const spec of RANGE_ROW_SPECS) {
    const labelBtn = button('range-row-label', '', actions.toggleTaste, `Adjust ${spec.title} taste`);
    const iconWrap = el('span', 'range-row-icon');
    iconWrap.innerHTML = spec.icon;
    labelBtn.append(iconWrap, el('div', 'range-row-text', el('strong', '', spec.title), el('span', 'range-row-sub', spec.subtitle(view.taste))));
    grid.append(el('div', 'grid-label-cell range-label-cell', labelBtn));

    summaries.forEach(summary => {
      if (summary) {
        grid.append(renderRangeCell(spec.id, summary, view.taste));
      } else {
        grid.append(el('div', 'range-cell loading', el('div', 'range-skeleton')));
      }
    });
  }

  panel.append(gridWrap);

  // Compact footer key explaining green comfort zone & range bar grammar
  const rangeFoot = el('footer', 'inspector-footer',
    el('span', 'foot-key', el('span', 'foot-zone-sw'), 'Your comfort zone'),
    el('span', 'foot-key', el('span', 'foot-bar-sw'), forecastMode ? 'Selected stretch range & average' : 'Middle 50% & 10–90% (8 regional sample days/mo)'),
  );
  panel.append(rangeFoot);

  return panel;
}
