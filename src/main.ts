// Written by AI on 2026.10.17 by model Claude Fable 5.1; redesigned & optimised on 2026.12.27 by model Gemini 4 Neon.
// Wires the light-atlas shell with granular dirty-checked rendering so panning/zooming never rebuilds DOM or canvases.
import './styles.css';
import {
  CYCLING_SLIDER_VALUES,
  GENERAL_SLIDER_VALUES,
  bandOf,
  createWeatherEngine,
  profileOfSliders,
  tasteFromSliders,
  type BandFilter,
  type MapLayer,
  type Period,
  type PointVerdict,
  type ProfileId,
  type WeatherEngine,
} from './engine';
import type { Actions } from './ui/actions';
import { fetchForecastIndex, fetchPlace, resolveSlug, type SearchResult } from './ui/api';
import { button, chevronIcon, closeIcon, el, shareIcon, tasteIcon } from './ui/dom';
import { countryFlag } from './ui/countries';
import { requestHome, inferredHome, timeZoneHome, isHomeWinter, regionalComparison } from './ui/home';
import { createHeadline, forecastFreshness, headlineContext, headlineSentence, nicestPlaces, placeNames, viewportRegion, type AnswerLine, type HeadlinePlace } from './ui/headline';
import { renderInspector, type InspectedPlaceView } from './ui/inspector';
import { LAYER_OPTIONS, renderMapLegend } from './ui/legend';
import { createMap, type ChosenPlace, type WeatherMap } from './ui/map';
import {
  DEFAULT_PERIOD,
  datedForecastPeriod,
  datedForecastRange,
  daysInPeriod,
  isForecast,
  periodTitle,
  periodWord,
  samePeriod,
  upcomingForecastDays,
  type ForecastIndex,
} from './ui/periods';
import { createSearch } from './ui/search';
import { rankingPopulation } from './ui/ranking';
import { drawShareCard, renderPoster, type ShareContext } from './ui/share';
import { DEFAULT_SLIDERS, buildLink, loadSavedView, parseLink, saveView, slidersAreDefault, type AppState, type Place, type SliderId } from './ui/state';
import { createTastePanel } from './ui/taste';
import { bandColour, textOnBand } from './palette';
import { DESIGN, withDesign } from './design';
import { renderTimeRail, type RailPlaceStrip } from './ui/timebar';

const PUBLIC_ORIGIN = 'https://nice.jjpcodes.com';
const dataUrl = '/data/v6';
const phone = matchMedia('(max-width: 720px)');

const link = parseLink(new URL(location.href));
const saved = loadSavedView();
const restoreSavedView = location.pathname === '/' && !location.search;

let state: AppState = {
  period: link.period ?? (restoreSavedView ? saved.period : null) ?? DEFAULT_PERIOD,
  sliders: { ...DEFAULT_SLIDERS, ...(restoreSavedView ? saved.sliders : {}), ...link.sliders },
  places: [],
  expanded: link.expanded,
  layer: link.layer ?? 'nice',
  bandFilter: null,
};

let forecast: ForecastIndex | null = null;
let headlineText = '';
let headlineRegion = 'the world';
let home = timeZoneHome();
let homeOverridden = false;
let rankedPlaces: HeadlinePlace[] = [];
let listOpen = false;
let listCandidates: ReturnType<WeatherMap['rankingCandidates']> | null = null;
let layerMenuOpen = false;
let tasteOpen = false;
let shareOpen = false;
let posterRequest = 0;
let periodProblem: string | null = null;
let barMessage: AnswerLine | null = null;
let cameraChosen = Boolean(saved.camera);
let framingPoster = false;
let weatherLoading = true;
let lastChangeWasTaste = false;
let updatingForTaste = false;
const weatherReadyWaiters: (() => void)[] = [];
let progressTimer: number | undefined;
let openPanels = '';
let remainingCitiesRequested = false;
let remainingCitiesReady = false;
let forecastRecordsReady = false;
const loadedClimateRecordKeys = new Set<string>();
const pendingClimateRecordKeys = new Set<string>();
let dataVersion = 0;
const placeRequests = new Map<string, number>();
let placeReqSeq = 0;
let sliderFrame = 0;

// Dirty-check signatures so pan/zoom never tears down Inspector, Time Rail, Legend, or Top Bar
let lastTopKey = '';
let lastLegendKey = '';
let lastInspectorKey = '';
let lastRailKey = '';
let lastListKey = '';

// ---------------------------------------------------------------- shell DOM

const app = document.getElementById('app')!;
const topBar = el('header', 'top-bar');
const topActions = el('div', 'top-actions');
const workspace = el('div', 'workspace');
const mapPane = el('div', 'map-pane');
const mapContainer = el('div', 'map');
const legendSlot = el('div', 'legend-slot');
const zoomControls = el('div', 'map-zoom');
const listSlot = el('div', 'list-slot');
const tasteSlot = el('div', 'taste-slot');
const inspectorPane = el('aside', 'inspector-pane');
const timeRailSlot = el('footer', 'time-rail');
const posterSlot = el('div', 'poster-slot');

const headline = createHeadline(() => toggleList());
const wordmark = button('wordmark-btn', 'Nice!', () => {
  if (state.places.length || state.expanded || state.layer !== 'nice' || state.bandFilter !== null) {
    state = { ...state, places: [], expanded: false, layer: 'nice', bandFilter: null };
    engine.setHoverBand(null);
    engine.setBandFilter(null);
    void engine.setMapLayer('nice').catch(showProblem);
    syncMapPins();
    render();
    updateLink();
  }
}, 'Nice Weather home');

mapPane.append(mapContainer, zoomControls, legendSlot, listSlot);
workspace.append(mapPane, inspectorPane, tasteSlot);
app.append(topBar, workspace, timeRailSlot, posterSlot);
app.dataset.design = DESIGN;

const startCamera = link.target?.kind === 'point'
  ? { center: [link.target.longitude, link.target.latitude] as const, zoom: link.target.zoom ?? 5 }
  : saved.camera;

const weatherMap: WeatherMap = await createMap(mapContainer, 'light', startCamera, dataUrl, home?.longitude);
const { map } = weatherMap;
window.niceWeatherMap = map;

zoomControls.append(
  button('', '+', () => map.zoomIn(), 'Zoom in'),
  button('', '−', () => map.zoomOut(), 'Zoom out'),
);

const engine: WeatherEngine = createWeatherEngine(map, {
  dataUrl,
  onRedraw: timing => {
    performance.measure('nice-weather-redraw', { start: performance.now() - timing.milliseconds, end: performance.now() });
    afterRedraw();
  },
  onLoadingChange(loading) {
    weatherLoading = loading;
    updatingForTaste = loading && lastChangeWasTaste;
    dataVersion++;
    if (!loading) {
      labelCities();
      for (const resolve of weatherReadyWaiters.splice(0)) resolve();
    }
    syncMapPins();
    render();
    if (updatingForTaste || progressTimer !== undefined) showTasteProgress();
  },
});
map.addLayer(engine.layer, 'sea');

const judge = (place: Place, period: Period = state.period): PointVerdict | null => engine.judgePoint(place.latitude, place.longitude, period);

let mapResizeFrame = 0;
const mapPaneObserver = new ResizeObserver(() => {
  cancelAnimationFrame(mapResizeFrame);
  mapResizeFrame = requestAnimationFrame(() => {
    if (!state.expanded) map.resize();
  });
});
mapPaneObserver.observe(mapPane);

// ---------------------------------------------------------------- records prefetch

function ensureInspectorRecords(): void {
  if (!state.places.length) return;
  if (isForecast(state.period)) {
    if (!forecastRecordsReady) {
      void engine.prepareForecast().then(() => {
        forecastRecordsReady = true;
        dataVersion++;
        render();
      }).catch(showProblem);
    }
  } else {
    const key = periodWord(state.period);
    if (loadedClimateRecordKeys.has(key) || loadedClimateRecordKeys.has('year') || pendingClimateRecordKeys.has(key)) return;
    pendingClimateRecordKeys.add(key);
    void engine.preparePeriodRecords(state.period).then(() => {
      pendingClimateRecordKeys.delete(key);
      loadedClimateRecordKeys.add(key);
      dataVersion++;
      render();
    }).catch(error => {
      pendingClimateRecordKeys.delete(key);
      showProblem(error);
    });
  }
}

// ---------------------------------------------------------------- actions

const actions: Actions = {
  setPeriod(period) {
    if (period.kind === 'forecast-day' && forecast) period = datedForecastPeriod(forecast, period.day);
    if (period.kind === 'forecast-days' && forecast) period = datedForecastRange(forecast, period.firstDay, period.lastDay);
    if (samePeriod(period, state.period)) return;
    state = { ...state, period };
    void applyPeriod();
    ensureInspectorRecords();
    render();
    updateLink();
  },
  setSlider(id: SliderId, value: number) {
    state = { ...state, sliders: { ...state.sliders, [id]: value } };
    lastChangeWasTaste = true;
    cancelAnimationFrame(sliderFrame);
    sliderFrame = requestAnimationFrame(() => {
      void engine.setTaste(tasteFromSliders(state.sliders)).catch(showProblem);
    });
  },
  commitSliders() {
    dataVersion++;
    render();
    updateLink();
  },
  setProfile(profile: ProfileId) {
    const next = profile === 'cycling' ? CYCLING_SLIDER_VALUES : GENERAL_SLIDER_VALUES;
    state = { ...state, sliders: { ...next } };
    tastePanel.update(state.sliders);
    lastChangeWasTaste = true;
    dataVersion++;
    void engine.setTaste(tasteFromSliders(state.sliders)).catch(showProblem);
    render();
    updateLink();
  },
  resetSliders() {
    actions.setProfile('general');
  },
  setLayer(layer: MapLayer) {
    layerMenuOpen = false;
    if (layer === state.layer) { render(); return; }
    state = { ...state, layer, bandFilter: null };
    engine.setHoverBand(null);
    engine.setBandFilter(null);
    void engine.setMapLayer(layer).then(() => { dataVersion++; render(); }).catch(showProblem);
    render();
    updateLink();
  },
  setBandFilter(filter: BandFilter) {
    state = { ...state, bandFilter: filter };
    engine.setBandFilter(filter);
    render();
  },
  setHoverBand(band: number | null) {
    // Pure WebGL uniform repaint (~1 ms), zero DOM rebuild
    engine.setHoverBand(band);
  },
  selectPoint(latitude, longitude, addToComparison = false) {
    addOrSelectPlace({ name: '', region: '', latitude, longitude, slug: null }, addToComparison);
  },
  selectSearchResult(result: SearchResult, addToComparison = false) {
    cameraChosen = true;
    const place: Place = { name: result.name, region: result.region, latitude: result.latitude, longitude: result.longitude, slug: result.slug ?? null };
    addOrSelectPlace(place, addToComparison);
    if (!state.expanded) {
      if (state.places.length > 1) fitPlacesOnMap(state.places);
      else map.flyTo({ center: [result.longitude, result.latitude], zoom: Math.max(map.getZoom(), 5) });
    }
  },
  startAddPlace() {
    tasteOpen = false;
    layerMenuOpen = false;
    listOpen = false;
    search.focusForCompare();
  },
  removePlace(index: number) {
    const next = state.places.filter((_, i) => i !== index);
    state = { ...state, places: next, expanded: next.length > 1 ? state.expanded : false };
    syncMapPins();
    render();
    updateLink();
  },
  clearPlaces() {
    state = { ...state, places: [], expanded: false };
    syncMapPins();
    render();
    updateLink();
  },
  setExpanded(expanded: boolean) {
    if (state.places.length < 2) expanded = false;
    if (expanded === state.expanded) return;
    state = { ...state, expanded };
    render();
    updateLink();
    if (!expanded) requestAnimationFrame(() => map.resize());
  },
  locate() {
    barMessage = { text: 'Finding your location…', warning: false };
    render();
    navigator.geolocation.getCurrentPosition(position => {
      const latitude = Math.round(position.coords.latitude * 100) / 100;
      const longitude = Math.round(position.coords.longitude * 100) / 100;
      map.flyTo({ center: [longitude, latitude], zoom: Math.max(map.getZoom(), 5) });
      cameraChosen = true;
      barMessage = null;
      homeOverridden = true;
      home = { name: 'Your location', region: '', latitude, longitude, slug: null };
      void fetchPlace(latitude, longitude).then(found => { home = found; render(); });
      actions.selectPoint(latitude, longitude, false);
    }, () => {
      barMessage = { text: 'Location unavailable. Search for a place instead.', warning: true };
      render();
    }, { timeout: 15000, enableHighAccuracy: true, maximumAge: 0 });
  },
  toggleTaste() {
    tasteOpen = !tasteOpen;
    if (tasteOpen) {
      layerMenuOpen = false;
      listOpen = false;
      void engine.prepareTaste().catch(showProblem);
    }
    render();
  },
  toggleShare() {
    if (shareOpen) { closePoster(); return; }
    void openPoster().catch(error => {
      barMessage = { text: error instanceof Error ? error.message : String(error), warning: true };
      render();
    });
  },
};

function placeIdentity(place: Place): string {
  return place.slug ?? `${place.latitude.toFixed(3)},${place.longitude.toFixed(3)}`;
}

function fitPlacesOnMap(places: readonly Place[]): void {
  if (places.length < 2) return;
  const lngs = places.map(p => p.longitude);
  const lats = places.map(p => p.latitude);
  const minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats);
  if (maxLng - minLng < 160) {
    map.fitBounds([[minLng, minLat], [maxLng, maxLat]], { padding: 70, maxZoom: 6, duration: 500 });
  }
}

function addOrSelectPlace(place: Place, addToComparison: boolean): void {
  listOpen = false;
  layerMenuOpen = false;
  barMessage = null;
  if (phone.matches) tasteOpen = false;

  const id = placeIdentity(place);
  let nextPlaces: Place[];
  if (addToComparison && state.places.length > 0) {
    const existing = state.places.findIndex(p => placeIdentity(p) === id);
    if (existing >= 0) nextPlaces = [...state.places];
    else nextPlaces = [...state.places.slice(0, 2), place];
  } else {
    nextPlaces = [place];
  }

  state = { ...state, places: nextPlaces, expanded: nextPlaces.length > 1 ? state.expanded : false };
  syncMapPins();
  ensureInspectorRecords();
  render();
  updateLink();

  const reqId = ++placeReqSeq;
  placeRequests.set(id, reqId);

  fetchPlace(place.latitude, place.longitude).then(loaded => {
    if (placeRequests.get(id) !== reqId) return;
    const resolved: Place = { name: loaded.name, region: loaded.region, latitude: loaded.latitude, longitude: loaded.longitude, slug: loaded.slug };
    const idx = state.places.findIndex(p => placeIdentity(p) === id);
    if (idx < 0) return;
    const updated = [...state.places];
    updated[idx] = resolved;
    state = { ...state, places: updated };
    syncMapPins();
    render();
    updateLink();
  }).catch(() => {
    if (placeRequests.get(id) !== reqId || place.name) return;
    const coordinates = `${Math.abs(place.latitude).toFixed(2)}° ${place.latitude >= 0 ? 'N' : 'S'}, ${Math.abs(place.longitude).toFixed(2)}° ${place.longitude >= 0 ? 'E' : 'W'}`;
    const idx = state.places.findIndex(p => placeIdentity(p) === id);
    if (idx < 0) return;
    const updated = [...state.places];
    updated[idx] = { ...place, name: coordinates };
    state = { ...state, places: updated };
    syncMapPins();
    render();
  });
}

function syncMapPins(): void {
  const pins: ChosenPlace[] = state.places.map(place => {
    const v = judge(place);
    const displayedNumber = v ? (state.period.kind === 'forecast-day' ? Math.floor(v.meanScore) : v.niceDayCount) : undefined;
    return { latitude: place.latitude, longitude: place.longitude, name: place.name, score: v?.meanScore, displayedNumber };
  });
  weatherMap.showChosenPlaces(pins);
}

function showTasteProgress(): void {
  window.clearTimeout(progressTimer);
  progressTimer = undefined;
  if (!updatingForTaste) { tastePanel.showProgress(undefined); return; }
  tastePanel.showProgress(engine.recordProgress);
  progressTimer = window.setTimeout(showTasteProgress, 200);
}

// ---------------------------------------------------------------- engine lifecycle

async function applyPeriod(): Promise<void> {
  const period = state.period;
  periodProblem = null;
  lastChangeWasTaste = false;
  weatherLoading = true;
  rankedPlaces = [];
  headlineText = `Where is it nice? ${periodTitle(period, forecast)}.`;
  dataVersion++;
  render();
  try {
    await engine.setPeriod(period);
    if (samePeriod(period, state.period)) {
      weatherLoading = engine.loading;
      afterRedraw();
    }
  } catch (error) {
    if (!samePeriod(period, state.period)) return;
    weatherLoading = false;
    periodProblem = `Weather could not be loaded. ${error instanceof Error ? error.message : String(error)}`;
    render();
  }
}

function showProblem(error: unknown): void {
  periodProblem = error instanceof Error ? error.message : String(error);
  render();
}

function afterRedraw(): void {
  if (!remainingCitiesRequested) {
    remainingCitiesRequested = true;
    void weatherMap.loadRemainingCities().then(() => {
      remainingCitiesReady = true;
      labelCities();
      renderHeadline();
    });
  }
  periodProblem = null;
  dataVersion++;
  labelCities();
  syncMapPins();
  render();
}

function updateHeadline(): void {
  if (shareOpen || framingPoster) return;
  workOutAnswer();
}

function workOutAnswer(): void {
  if (!remainingCitiesReady || weatherLoading || state.expanded) return;
  const population = rankingPopulation(map.getZoom());
  const candidates = listOpen && listCandidates ? listCandidates : weatherMap.rankingCandidates(population);
  headlineRegion = viewportRegion(map.getBounds());
  rankedPlaces = nicestPlaces(engine, candidates, daysInPeriod(state.period, forecast), map.getBounds(), 8, population);
  headlineText = !candidates.length
    ? 'No towns in view. Click any spot on the map.'
    : !rankedPlaces.length && candidates.some(place => engine.pointLoading(place.latitude, place.longitude))
      ? 'Finding the nicest places on this map…'
      : headlineSentence(state.period, forecast, rankedPlaces.slice(0, 3), headlineRegion);
}

function labelCities(): void {
  if (weatherLoading) return;
  updateHeadline();
  const priority = new Set(rankedPlaces.slice(0, 3).map(place => place.slug));
  const bounds = map.getBounds();
  const longitudeWidth = bounds.getEast() - bounds.getWest();
  const paddedWest = bounds.getWest() - longitudeWidth / 4;
  const paddedLongitudeWidth = longitudeWidth * 1.5;
  const latitudePadding = (bounds.getNorth() - bounds.getSouth()) / 4;
  const south = Math.max(-90, bounds.getSouth() - latitudePadding);
  const north = Math.min(90, bounds.getNorth() + latitudePadding);
  const filterLongitude = paddedLongitudeWidth < 360;
  const labelCandidates = weatherMap.labelCandidates().filter(place => {
    if (place.latitude < south || place.latitude > north) return false;
    return !filterLongitude || (((place.longitude - paddedWest) % 360) + 360) % 360 <= paddedLongitudeWidth;
  });
  const cities = [...new Map([...labelCandidates, ...weatherMap.visibleCities().filter(place => priority.has(place.slug))].map(place => [place.slug, place])).values()];
  const counts = engine.countPoints(cities);
  const scores = engine.scorePoints(cities);
  weatherMap.labelCities(
    cities,
    scores,
    state.period.kind === 'forecast-day' ? scores.map(Math.floor) : Float32Array.from(cities, (_, index) => counts[index * 3]),
    rankedPlaces.slice(0, 3).map(place => place.slug!),
  );
}

function chooseRankedPlace(place: HeadlinePlace): void {
  actions.selectSearchResult({ ...place, region: place.region ?? '', slug: place.slug }, false);
}

function toggleList(): void {
  listCandidates = listOpen ? null : weatherMap.rankingCandidates(rankingPopulation(map.getZoom()));
  listOpen = !listOpen;
  tasteOpen = false;
  layerMenuOpen = false;
  render();
}

function renderList(): void {
  const key = listOpen ? `${periodWord(state.period)}|${dataVersion}|${rankedPlaces.map(p => p.slug).join(',')}` : 'closed';
  if (key === lastListKey) return;
  lastListKey = key;
  if (!listOpen) { listSlot.replaceChildren(); return; }
  const days = daysInPeriod(state.period, forecast);
  const close = button('icon-button', '', toggleList, 'Close');
  close.innerHTML = closeIcon;
  const title = state.period.kind === 'forecast-day' ? 'Highest scores' : 'Nicest places';
  const list = el('section', 'place-list panel',
    el('header', 'panel-header',
      el('div', '', el('h2', 'panel-title', title), el('p', 'panel-subtitle', state.period.kind === 'forecast-day' ? 'Score out of 100' : `Nice days out of ${days}`)),
      close,
    ),
  );
  const rows = el('ol', 'ranked-places');
  if (!rankedPlaces.length) list.append(el('p', 'home-line', headlineText));
  rankedPlaces.slice(0, 6).forEach((place, index) => {
    const count = el('span', 'count-pill', state.period.kind === 'forecast-day' ? Math.floor(place.score) : Math.round(place.niceDayCount));
    count.style.background = bandColour(place.score);
    count.style.color = textOnBand(place.score);
    const row = button('ranked-place', el('span', 'rank-number', index + 1), () => chooseRankedPlace(place));
    row.append(
      el('span', 'rank-name', el('span', '', `${countryFlag(place)} ${place.name}`.trim()), el('small', '', state.period.kind === 'forecast-day' ? bandOf(place.score) : `nice ${place.niceDayCount} · perfect ${place.perfectDayCount}`)),
      count,
    );
    rows.append(el('li', '', row));
  });
  if (rankedPlaces.length) list.append(rows);
  const regional = regionalComparison(home);
  const yardsticks = [home ? comparisonLine('Home', home) : null, regional.name !== home?.name ? comparisonLine('Compare', regional) : null].filter(Boolean) as HTMLElement[];
  if (yardsticks.length) list.append(el('div', 'home-lines', ...yardsticks));
  listSlot.replaceChildren(list);
}

function comparisonLine(label: string, place: Place): HTMLElement | null {
  const v = judge(place);
  if (!v) return null;
  const figures = state.period.kind === 'forecast-day'
    ? `${Math.floor(v.meanScore)}/100, ${v.band}.`
    : `${Math.round(v.niceDayCount)} of ${v.countedDays ?? daysInPeriod(state.period, forecast)} nice days.`;
  return el('p', 'home-line', `${label}: `, button('inline-place', `${countryFlag(place)} ${place.name}`.trim(), () => actions.selectSearchResult(place)), ` · ${figures}`);
}

// ---------------------------------------------------------------- share poster

function closePoster(): void {
  posterRequest++;
  shareOpen = false;
  posterSlot.replaceChildren();
  labelCities();
  render();
}

function weatherReady(): Promise<void> {
  return weatherLoading ? new Promise(resolve => weatherReadyWaiters.push(resolve)) : Promise.resolve();
}

function shareContext(): ShareContext {
  const primary = state.places[0] ?? null;
  const primaryVerdict = primary ? judge(primary) : null;
  return {
    map,
    place: primary,
    verdict: primaryVerdict,
    period: state.period,
    forecast,
    headline: headlineText,
    subjects: state.places,
    link: new URL(buildLink(
      primary ? state : { ...state, places: [{ name: '', region: '', slug: null, latitude: map.getCenter().lat, longitude: map.getCenter().lng }] },
      map.getZoom(),
    ), PUBLIC_ORIGIN).href,
  };
}

async function openPoster(): Promise<void> {
  const request = ++posterRequest;
  shareOpen = true;
  posterSlot.replaceChildren(el('section', 'poster-overlay making', el('p', 'poster-status', 'Making the share image…')));
  render();
  await weatherReady();
  if (request !== posterRequest) return;
  workOutAnswer();
  const context = shareContext();
  framingPoster = true;
  try {
    const poster = await renderPoster(context, closePoster);
    if (request === posterRequest) posterSlot.replaceChildren(poster);
  } catch (error) {
    if (request === posterRequest) closePoster();
    throw error;
  } finally {
    framingPoster = false;
  }
}

// ---------------------------------------------------------------- granular UI render

const tastePanel = createTastePanel(state.sliders, actions);
tasteSlot.append(tastePanel.element);
const search = createSearch(actions);

function buildLayerControl(): HTMLElement {
  const current = LAYER_OPTIONS.find(o => o.id === state.layer) ?? LAYER_OPTIONS[0];
  const trigger = button(`button${layerMenuOpen || state.layer !== 'nice' ? ' selected' : ''}`, '', () => {
    layerMenuOpen = !layerMenuOpen;
    if (layerMenuOpen) { tasteOpen = false; listOpen = false; }
    render();
  }, 'Map layer');
  const chev = el('span', 'button-icon');
  chev.innerHTML = chevronIcon;
  trigger.append(el('span', '', phone.matches ? current.shortLabel : `Layer: ${current.shortLabel}`), chev);
  trigger.setAttribute('aria-expanded', String(layerMenuOpen));

  const wrap = el('div', 'layer-menu-wrap', trigger);
  if (layerMenuOpen) {
    const menu = el('div', 'layer-menu panel');
    menu.setAttribute('role', 'menu');
    for (const option of LAYER_OPTIONS) {
      const item = button(`layer-option${option.id === state.layer ? ' selected' : ''}`, '', () => actions.setLayer(option.id));
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(option.id === state.layer));
      item.append(el('strong', '', option.label), el('span', 'muted', option.description));
      menu.append(item);
    }
    wrap.append(menu);
  }
  return wrap;
}

function buildRailStrips(): RailPlaceStrip[] {
  const forecastMode = isForecast(state.period);
  const targets: readonly Place[] = state.places.length ? state.places : home ? [home] : [];
  return targets.map(place => {
    const shortName = place.name ? place.name.slice(0, 3).toUpperCase() : 'MAP';
    if (forecastMode) {
      const inspected = engine.inspectPointForecast(place.latitude, place.longitude);
      if (inspected) return { label: shortName, scores: inspected.map(d => d.score) };
      const count = forecast?.days ?? 14;
      const scores = Array.from({ length: count }, (_, day) => judge(place, { kind: 'forecast-day', day })?.meanScore ?? NaN);
      return { label: shortName, scores };
    }
    const scores = Array.from({ length: 12 }, (_, idx) => judge(place, { kind: 'month', month: (idx + 1) as 1 })?.meanScore ?? NaN);
    return { label: shortName, scores };
  });
}

/** Lightweight headline-only refresh used on pan/zoom so the rest of the DOM and canvases stay untouched. */
function renderHeadline(): void {
  const status: AnswerLine | null = periodProblem
    ? { text: periodProblem, warning: true }
    : updatingForTaste && rankedPlaces.length ? null
    : weatherLoading ? { text: 'Loading weather…', warning: false }
    : !rankedPlaces.length ? { text: headlineText, warning: false } : null;
  const yourWinter = isHomeWinter(state.period, home);
  headline.set(
    updatingForTaste ? 'Updating map for your taste…' : headlineContext(state.period, forecast, headlineRegion, yourWinter),
    status ? null : placeNames(rankedPlaces, chooseRankedPlace),
    status,
    updatingForTaste,
  );
  if (!state.places.length) document.title = headlineText || 'Nice Weather';
  if (listOpen) renderList();
}

function render(): void {
  renderHeadline();

  const tasteIsDefault = slidersAreDefault(state.sliders);
  const activeProfile = profileOfSliders(state.sliders);
  const profileWord = activeProfile === 'general' ? 'General' : activeProfile === 'cycling' ? 'Cycling' : 'Custom';
  const pWord = periodWord(state.period);
  const slidersKey = Object.values(state.sliders).join(',');
  const placesKey = state.places.map(p => `${p.name}|${p.region}|${p.slug ?? ''}`).join(';');

  // 1. Top bar controls (only rebuild when tool button state or viewport class changes)
  const topKey = `${phone.matches}|${state.layer}|${layerMenuOpen}|${tasteOpen}|${tasteIsDefault}|${profileWord}|${shareOpen}`;
  if (topKey !== lastTopKey) {
    lastTopKey = topKey;
    const layerCtrl = buildLayerControl();
    const tasteBtn = button(`${phone.matches ? 'icon-button' : 'button'}${tasteOpen ? ' selected' : ''}${!tasteIsDefault ? ' changed' : ''}`, '', actions.toggleTaste, 'Your taste');
    if (phone.matches) tasteBtn.innerHTML = tasteIcon;
    else tasteBtn.textContent = `Taste · ${profileWord}`;
    tasteBtn.setAttribute('aria-pressed', String(tasteOpen));

    const shareBtn = button(`${phone.matches ? 'icon-button' : 'button'}${shareOpen ? ' selected' : ''}`, '', actions.toggleShare, 'Share');
    if (phone.matches) shareBtn.innerHTML = shareIcon;
    else shareBtn.textContent = 'Share';

    if (phone.matches) {
      topActions.replaceChildren(search.openButton, layerCtrl, tasteBtn, shareBtn);
      topBar.replaceChildren(wordmark, topActions, search.field);
    } else {
      topActions.replaceChildren(layerCtrl, tasteBtn, shareBtn);
      topBar.replaceChildren(wordmark, search.field, headline.element, topActions);
    }
  }

  // 2. Floating map legend
  const filterKey = state.bandFilter ? `${state.bandFilter.mode}:${state.bandFilter.band}` : 'none';
  const legendKey = `${state.layer}|${filterKey}|${pWord}|${forecast?.days ?? 14}`;
  if (legendKey !== lastLegendKey) {
    lastLegendKey = legendKey;
    const legendCaption = state.layer === 'nice'
      ? (state.period.kind === 'forecast-day' ? 'Hover to highlight · click to filter' : `City pills: nice days of ${daysInPeriod(state.period, forecast)} · hover to highlight · click to filter`)
      : 'Hover a factor to highlight · click to lock';
    legendSlot.replaceChildren(renderMapLegend(state.layer, state.bandFilter, actions.setBandFilter, actions.setHoverBand, legendCaption));
  }

  // 3. Ranked places popover
  renderList();

  // 4. Unified 1-to-3 place inspector (never torn down during map pan/zoom)
  const inspectorKey = `${placesKey}|${pWord}|${slidersKey}|${state.expanded}|${dataVersion}|${forecastRecordsReady}|${loadedClimateRecordKeys.size}|${updatingForTaste}|${periodProblem ?? ''}`;
  if (inspectorKey !== lastInspectorKey) {
    lastInspectorKey = inspectorKey;
    if (state.places.length > 0) {
      const inspectedPlaces: InspectedPlaceView[] = state.places.map(place => ({
        place,
        verdict: judge(place),
        forecastDays: engine.inspectPointForecast(place.latitude, place.longitude),
        yearMonths: engine.inspectPointYear(place.latitude, place.longitude),
        loading: weatherLoading || engine.pointLoading(place.latitude, place.longitude),
      }));
      inspectorPane.replaceChildren(renderInspector({
        places: inspectedPlaces,
        period: state.period,
        forecast,
        taste: tasteFromSliders(state.sliders),
        expanded: state.expanded,
        problem: periodProblem,
        updating: updatingForTaste,
      }, actions));
    } else {
      inspectorPane.replaceChildren();
    }
  }

  // 5. Persistent bottom Time Rail
  const note = barMessage ?? (isForecast(state.period) && forecast ? forecastFreshness(forecast) : null);
  const railKey = `${pWord}|${placesKey}|${slidersKey}|${dataVersion}|${forecast?.run ?? ''}|${note?.text ?? ''}|${home?.name ?? ''}`;
  if (railKey !== lastRailKey) {
    lastRailKey = railKey;
    timeRailSlot.replaceChildren(renderTimeRail({
      period: state.period,
      forecast,
      note,
      homeLatitude: home?.latitude,
      strips: buildRailStrips(),
    }, actions));
  }

  // App state classes
  tastePanel.element.hidden = !tasteOpen;
  app.classList.toggle('taste-open', tasteOpen);
  app.classList.toggle('share-open', shareOpen);
  app.classList.toggle('list-open', listOpen);
  app.classList.toggle('single-place', state.places.length === 1);
  app.classList.toggle('comparing-places', state.places.length > 1);
  app.classList.toggle('expanded-mode', state.expanded && state.places.length > 1);
  if (state.places.length) {
    document.title = `${state.places.map(p => p.name || 'Spot').join(' vs ')} · Nice Weather`;
  }

  const panels = `${tasteOpen} ${listOpen} ${state.places.length} ${state.expanded} ${shareOpen}`;
  if (panels !== openPanels) {
    openPanels = panels;
    requestAnimationFrame(() => {
      if (!state.expanded) map.resize();
      if (!weatherLoading && !shareOpen) labelCities();
    });
  }
}

function rememberView(): void {
  const centre = map.getCenter();
  saveView(state, cameraChosen ? { center: [centre.lng, centre.lat], zoom: map.getZoom() } : null);
}

function updateLink(): void {
  rememberView();
  const next = withDesign(buildLink(state, map.getZoom()));
  history.replaceState(null, '', next);
}

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || (event.target instanceof HTMLInputElement && event.target.type === 'search')) return;
  if (shareOpen) { actions.toggleShare(); return; }
  if (layerMenuOpen) { layerMenuOpen = false; render(); return; }
  if (tasteOpen) { tasteOpen = false; render(); return; }
  if (listOpen) { listOpen = false; render(); return; }
  if (state.expanded) { actions.setExpanded(false); return; }
  if (state.places.length) { actions.clearPlaces(); }
});
document.addEventListener('click', event => {
  if (layerMenuOpen && !(event.target instanceof Node && (event.target as Element).closest?.('.layer-menu-wrap'))) {
    layerMenuOpen = false;
    render();
  }
});
phone.addEventListener('change', render);

// ---------------------------------------------------------------- map events (zero full-DOM rebuilds on pan/zoom!)

map.on('click', event => {
  const addToCompare = event.originalEvent.shiftKey && state.places.length > 0 && state.places.length < 3;
  const city = map.queryRenderedFeatures(event.point, { layers: ['headline-labels', 'city-labels'] })[0];
  if (city?.geometry.type === 'Point') {
    const { longitude, latitude } = city.properties;
    actions.selectSearchResult({ name: city.properties.name, region: '', slug: city.properties.slug, latitude, longitude }, addToCompare);
  } else {
    actions.selectPoint(event.lngLat.lat, event.lngLat.lng, addToCompare);
  }
});
for (const layer of ['headline-labels', 'city-labels']) {
  map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
}
let moveLabelTimer: number | undefined;
map.on('movestart', () => {
  window.clearTimeout(moveLabelTimer);
});
map.on('dragstart', () => { cameraChosen = true; });
map.on('zoomstart', event => { if (event.originalEvent) cameraChosen = true; });
map.on('moveend', () => {
  listCandidates = null;
  rememberView();
  if (state.places.length && !state.places[0].slug) updateLink();
  if (weatherLoading) return;
  window.clearTimeout(moveLabelTimer);
  // Debounce GeoJSON city-score worker updates so continuous trackpad panning/pinching stays at 60-120 fps.
  moveLabelTimer = window.setTimeout(() => {
    if (weatherLoading) return;
    labelCities();
    renderHeadline();
  }, 140);
});
map.on('idle', () => requestAnimationFrame(() => {
  if (weatherLoading) return;
  const previous = JSON.stringify(rankedPlaces);
  const previousRegion = headlineRegion;
  updateHeadline();
  if (previous !== JSON.stringify(rankedPlaces) || previousRegion !== headlineRegion) {
    labelCities();
    renderHeadline();
  }
}));
void weatherMap.citiesReady.then(() => {
  labelCities();
  if (!weatherLoading) renderHeadline();
});

// ---------------------------------------------------------------- boot

window.niceWeatherShareCard = (width: number, height: number) => drawShareCard(width, height, shareContext());

void requestHome().then(async found => {
  const inferred = found ?? await inferredHome();
  if (homeOverridden) return;
  home = inferred;
  render();
}).catch(() => {});

forecast = await fetchForecastIndex(dataUrl).catch(() => null);
if (forecast) {
  if (state.period.kind === 'forecast-day') {
    const day = state.period.date ? Math.round((Date.parse(`${state.period.date}T12:00:00Z`) - Date.parse(`${forecast.firstDate}T12:00:00Z`)) / 86_400_000) : state.period.day;
    if (upcomingForecastDays(forecast).includes(day)) state = { ...state, period: datedForecastPeriod(forecast, day) };
    else state = { ...state, period: { kind: 'forecast' } };
  } else if (state.period.kind === 'forecast-days' && state.period.firstDate && state.period.lastDate) {
    const d0 = Math.round((Date.parse(`${state.period.firstDate}T12:00:00Z`) - Date.parse(`${forecast.firstDate}T12:00:00Z`)) / 86_400_000);
    const d1 = Math.round((Date.parse(`${state.period.lastDate}T12:00:00Z`) - Date.parse(`${forecast.firstDate}T12:00:00Z`)) / 86_400_000);
    if (d0 >= 0 && d1 < forecast.days && d0 <= d1) state = { ...state, period: datedForecastRange(forecast, d0, d1) };
    else state = { ...state, period: { kind: 'forecast' } };
  }
}

render();
void engine.setTaste(tasteFromSliders(state.sliders)).catch(showProblem);
void applyPeriod();
if (state.layer !== 'nice') void engine.setMapLayer(state.layer).catch(showProblem);

async function resolveExtraSlugs(slugs: readonly string[], restoreExpanded: boolean): Promise<void> {
  for (const raw of slugs) {
    if (state.places.length >= 3) break;
    if (raw.startsWith('@')) {
      const m = /^@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(raw);
      if (m) addOrSelectPlace({ name: '', region: '', latitude: Number(m[1]), longitude: Number(m[2]), slug: null }, true);
    } else {
      const found = await resolveSlug(raw).catch(() => null);
      if (found) addOrSelectPlace(found, true);
    }
  }
  if (restoreExpanded && state.places.length > 1) {
    state = { ...state, expanded: true };
    render();
  } else if (state.places.length > 1 && !state.expanded) {
    fitPlacesOnMap(state.places);
  }
}

if (link.target?.kind === 'point') {
  actions.selectPoint(link.target.latitude, link.target.longitude, false);
  if (link.withSlugs.length) void resolveExtraSlugs(link.withSlugs, link.expanded);
} else if (restoreSavedView && saved.places?.length) {
  state = { ...state, places: saved.places.slice(0, 3) };
  syncMapPins();
  ensureInspectorRecords();
  render();
} else if (link.target?.kind === 'slug') {
  const place = await resolveSlug(link.target.slug).catch(() => null);
  if (place) {
    map.jumpTo({ center: [place.longitude, place.latitude], zoom: Math.max(map.getZoom(), 5) });
    addOrSelectPlace(place, false);
    if (link.withSlugs.length) void resolveExtraSlugs(link.withSlugs, link.expanded);
  } else {
    barMessage = { text: 'Place not found. Search for it, or click the map.', warning: true };
    render();
  }
}

declare global {
  interface Window { niceWeatherShareCard: (width: number, height: number) => Promise<Blob>; niceWeatherMap: unknown }
}
