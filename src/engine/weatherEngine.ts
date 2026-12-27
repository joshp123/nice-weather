// Written by AI on 2026.10.17 by model gpt-6.1-sol.
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl';
import { bands } from '../palette';
import type { BandFilter, EngineOptions, InspectedDay, MapLayer, Period, Point, PointVerdict, RedrawTiming, WeatherEngine } from './index';
import { COLD_GRADE_BY_FEELS_IN_SUN, DEFAULT_TASTE, EVENING_GRADE_BY_FEELS_AT_21, HEAT_GRADE_BY_FEELS_IN_SHADE, HUMIDITY_FACTOR_BY_DEW_POINT, RAIN_FACTOR_BY_MM, WIND_FACTOR_BY_KMH, decodeDay, readCurve, type Taste } from './taste';
import { WeatherData, isForecastPeriod, type Cells, type PeriodData, type Records, type ScoreImage } from './data';
import type { ReasonImage } from './reasonImages';
import { PointSampler, inspectPeriodPoint, readMapPoint } from './sampling';
import { DefaultPlaces } from './defaultPlaces';
import { NamedPlaces } from './namedPlaces';
import { FineMap } from './fineMap';
import { CELL_TEXTURE_WIDTH, SHIFT_LEVELS, fullscreenVertex, scoringFragment, resolveFragment, prepFineFragment, prepCoarseFragment, mapVertex, mapFragment, categoricalMapFragment } from './shaders';

function periodKey(period: Period): string {
  if (period.kind === 'forecast-days') return `forecast-days:${period.firstDay}:${period.lastDay}`;
  return period.kind === 'months' ? `months:${period.startMonth}:${period.endMonth}` : period.kind === 'month' ? `month:${period.month}` : period.kind === 'season' ? `season:${period.season}` : period.kind === 'forecast-day' ? `forecast-day:${period.day}` : period.kind;
}

const MUTED_BAND_HEX = '#d5dbe1e8';
const LAYER_PALETTES: Record<Exclude<MapLayer, 'nice'>, readonly string[]> = {
  // Cold, Hot, Rain, Wind, Muggy, Nice (mapped to score slots 0..5)
  'why-not': ['#8fb5d9f0', '#ef9a6cf0', '#6d87d8f0', '#58b8b0f0', '#be84c7f0', '#f7c948f2'],
  // Warmth 14:00 sun (°C): <8, 8-14, 14-18, 18-23, 23-28, >28
  warmth: ['#5b7eb5f0', '#79a8d4f0', '#74c6c4f0', '#5cc68af0', '#f7c948f0', '#e87952f0'],
  // Walk home 21:00 (°C): <6, 6-11, 11-15, 15-19, 19-24, >24
  evening: ['#5472a8f0', '#79a8d4f0', '#74c6c4f0', '#5cc68af0', '#f7c948f0', '#e87952f0'],
  // Rain (mm/day): <0.2, 0.2-0.5, 0.5-1.5, 1.5-3, 3-6, >6
  rain: ['#f0eee8e8', '#c8e0f0f0', '#8bbbe2f0', '#5592d4f0', '#3968b8f0', '#2b408af0'],
  // Wind (km/h): <8, 8-14, 14-20, 20-26, 26-34, >34
  wind: ['#efe9d6f0', '#bfe0c8f0', '#7dc7a8f0', '#48a4a6f0', '#4b79b8f0', '#694e9af0'],
  // Dew point (°C): <8, 8-13, 13-17, 17-20, 20-23, >23
  humidity: ['#e8efe8f0', '#b5dec6f0', '#6dc598f0', '#e5cc68f0', '#e89056f0', '#c95252f0'],
};

function quantiseToScoreBand(value: number, thresholds: readonly [number, number, number, number, number]): number {
  if (value < thresholds[0]) return 12;
  if (value < thresholds[1]) return 25 + 15 * (value - thresholds[0]) / Math.max(0.01, thresholds[1] - thresholds[0]);
  if (value < thresholds[2]) return 40 + 15 * (value - thresholds[1]) / Math.max(0.01, thresholds[2] - thresholds[1]);
  if (value < thresholds[3]) return 55 + 15 * (value - thresholds[2]) / Math.max(0.01, thresholds[3] - thresholds[2]);
  if (value < thresholds[4]) return 70 + 15 * (value - thresholds[3]) / Math.max(0.01, thresholds[4] - thresholds[3]);
  return Math.min(99, 85 + 14 * Math.min(1, (value - thresholds[4]) / Math.max(1, thresholds[4] - thresholds[3])));
}

type PendingFrame = { started: number; resolve: (timing: RedrawTiming) => void; reject: (error: Error) => void };
type Programs = { score: WebGLProgram; resolve: WebGLProgram; prepFine: WebGLProgram; prepCoarse: WebGLProgram; map: WebGLProgram; catMap: WebGLProgram };
type CellMeans = Readonly<{ data: PeriodData; sun14: Float32Array; shade15: Float32Array; eve21: Float32Array; rain: Float32Array; wind: Float32Array; dew: Float32Array }>;
type CategoryTextures = Readonly<{ a: Uint8Array; b: Uint8Array }>;

export class BrowserWeatherEngine implements WeatherEngine {
  readonly layer: CustomLayerInterface;
  private source: WeatherData;
  private defaultPlaces: DefaultPlaces;
  private namedPlaces: NamedPlaces;
  private fineMap: FineMap;
  private reportedLoading = false;
  private hasPeriod = false;
  private loadState = false;
  private scoreImage?: ScoreImage;
  private imageTexture?: WebGLTexture;
  private uploadedImage?: ScoreImage;
  private mapLayer: MapLayer = 'nice';
  private bandFilter: BandFilter = null;
  private hoverBand: number | null = null;
  private layerImage?: ScoreImage;
  private layerTexture?: WebGLTexture;
  private uploadedLayerImage?: ScoreImage;
  private catData?: CategoryTextures;
  private uploadedCatData?: CategoryTextures;
  private catTexA?: WebGLTexture;
  private catTexB?: WebGLTexture;
  private cellMeansCache?: CellMeans;
  private fineDeltaTex?: WebGLTexture;
  private coarseGridTex?: WebGLTexture;
  private preppedSource?: { texture: WebGLTexture; revision: number };
  private displayedGrid?: { kind: 'scalar'; source: WebGLTexture; scale: number; round: boolean } | { kind: 'cat' };
  private gpuRevision = -1;
  private recordRequest?: Promise<{ cells: Cells; data: PeriodData }>;
  private yearRequested = false;
  private periodError?: Error;
  private cells?: Cells;
  private data?: PeriodData;
  private period: Period = { kind: 'month', month: 1 };
  private taste: Taste = DEFAULT_TASTE;
  private sampler?: PointSampler;
  private periodSamplers = new Map<string, PointSampler>();
  private gl?: WebGL2RenderingContext;
  private programs?: Programs;
  private quad?: WebGLVertexArrayObject;
  private framebuffer?: WebGLFramebuffer;
  private ordinals?: WebGLTexture;
  private offsets?: WebGLTexture;
  private scores?: WebGLTexture;
  private fineScores?: WebGLTexture;
  private recordTextures = new Map<Records, WebGLTexture>();
  private uploadedOffsets = new Set<number>();
  private resources: { textures: WebGLTexture[]; buffers: WebGLBuffer[] } = { textures: [], buffers: [] };
  private revision = 0;
  private drawnRevision = -1;
  private readbackRevision = -1;
  private fineScoreReadback?: Float32Array;
  private periodRequest = 0;
  private pending: PendingFrame[] = [];
  private destroyed = false;
  private landColour: number[];
  private edgePixels: number;

  constructor(private map: MapLibreMap, private options: EngineOptions) {
    this.edgePixels = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--map-band-edge-pixels'));
    this.landColour = premultipliedRgba(`${getComputedStyle(document.documentElement).getPropertyValue('--map-land').trim()}ff`);
    const dataUrl = (options.dataUrl ?? '/data/v6').replace(/\/$/, '');
    this.source = new WeatherData(dataUrl);
    this.defaultPlaces = new DefaultPlaces(new URL('/api/place', new URL(dataUrl, window.location.href)).href, () => {
      if (this.destroyed) return;
      this.notifyLoading();
      if (this.hasPeriod) this.options.onRedraw?.({ milliseconds: 0, period: this.period, revision: this.revision });
    });
    this.namedPlaces = new NamedPlaces(dataUrl, () => {
      if (this.destroyed) return;
      this.map.triggerRepaint();
      if (this.hasPeriod) this.options.onRedraw?.({ milliseconds: 0, period: this.period, revision: this.revision });
    });
    this.fineMap = new FineMap(map, new URL('/api/fine-map', new URL(dataUrl, window.location.href)).href, () => {
      if (this.destroyed) return;
      this.map.triggerRepaint();
      if (this.hasPeriod) this.options.onRedraw?.({ milliseconds: 0, period: this.period, revision: this.revision });
    });
    this.layer = {
      id: 'weather-v6', type: 'custom', renderingMode: '2d',
      onAdd: (_map, context) => this.onAdd(context),
      render: (_context, input) => this.render(input),
      onRemove: () => this.destroy(),
    };
  }

  private isClimate(period: Period = this.period): boolean { return !isForecastPeriod(period); }

  private usesPrecomputedImage(): boolean {
    return this.isDefaultTaste() && this.period.kind !== 'forecast-days' && this.mapLayer === 'nice';
  }

  get loading(): boolean { return this.loadState || (this.usesPrecomputedImage() && this.defaultPlaces.loading(this.period)); }

  get recordProgress(): number | null { return this.source.recordProgress; }

  async reasonImage(): Promise<ReasonImage | null> {
    if (!this.isDefaultTaste() || this.destroyed || !this.hasPeriod) return null;
    const period = this.period, image = await (await import('./reasonImages')).loadReasonImage(this.source, period);
    return period === this.period && this.isDefaultTaste() && !this.destroyed ? image : null;
  }

  private setLoading(loading: boolean): void {
    if (this.loadState === loading) return;
    this.loadState = loading;
    this.notifyLoading();
  }

  private notifyLoading(): void {
    const loading = this.loading;
    if (this.reportedLoading === loading) return;
    this.reportedLoading = loading;
    this.options.onLoadingChange?.(loading);
  }

  private isDefaultTaste(): boolean {
    return (Object.keys(DEFAULT_TASTE) as (keyof Taste)[]).every(key => this.taste[key] === DEFAULT_TASTE[key]);
  }

  async setPeriod(period: Period): Promise<void> {
    const request = ++this.periodRequest;
    this.periodError = undefined;
    this.hasPeriod = true;
    this.period = { ...period };
    this.fineMap.setPeriod(this.period, this.usesPrecomputedImage());
    this.data = undefined;
    this.sampler = undefined;
    this.scoreImage = undefined;
    this.layerImage = undefined;
    this.catData = undefined;
    this.recordRequest = undefined;
    this.revision++;
    this.map.triggerRepaint();
    this.setLoading(true);
    await this.displayPeriod(request);
  }

  async prepareYear(): Promise<void> {
    this.yearRequested = true;
    if (!this.isDefaultTaste()) await Promise.all([this.source.cells, this.source.load({ kind: 'year' })]);
  }

  async prepareForecast(): Promise<void> {
    const [cells] = await Promise.all([this.source.cells, this.source.load({ kind: 'forecast' })]);
    this.cells = cells;
  }

  async prepareClimateRecords(): Promise<void> {
    this.yearRequested = true;
    const [cells] = await Promise.all([this.source.cells, this.source.load({ kind: 'year' })]);
    this.cells = cells;
  }

  async setMapLayer(layer: MapLayer): Promise<void> {
    if (this.mapLayer === layer) return;
    this.mapLayer = layer;
    this.layerImage = undefined;
    this.catData = undefined;
    this.fineMap.setPeriod(this.period, this.usesPrecomputedImage());
    if (!this.hasPeriod) return;
    if (layer === 'nice' && this.usesPrecomputedImage() && this.scoreImage) {
      this.revision++;
      this.map.triggerRepaint();
      await this.requestFrame();
      return;
    }
    if (this.cells && this.data && layer !== 'nice') {
      this.catData = layer === 'why-not' ? this.buildWhyNotTextures(this.cells, this.data) : undefined;
      this.layerImage = layer !== 'why-not' ? this.buildLayerImage(this.cells, this.data, layer) : undefined;
      await this.requestFrame();
      return;
    }
    this.revision++;
    this.map.triggerRepaint();
    this.setLoading(true);
    await this.displayPeriod(this.periodRequest);
  }

  setBandFilter(filter: BandFilter): void {
    this.bandFilter = filter;
    this.map.triggerRepaint();
  }

  setHoverBand(band: number | null): void {
    if (this.hoverBand === band) return;
    this.hoverBand = band;
    this.map.triggerRepaint();
  }

  inspectPointForecast(latitude: number, longitude: number): readonly InspectedDay[] | null {
    if (!this.cells || this.destroyed) return null;
    const data = this.source.loaded({ kind: 'forecast' });
    if (!data) return null;
    return inspectPeriodPoint(latitude, longitude, this.cells, data, this.taste);
  }

  inspectPointYear(latitude: number, longitude: number): readonly (readonly InspectedDay[])[] | null {
    if (!this.cells || this.destroyed) return null;
    const data = this.source.loaded({ kind: 'year' });
    if (!data) return null;
    const flat = inspectPeriodPoint(latitude, longitude, this.cells, data, this.taste);
    if (!flat || flat.length !== 96) return null;
    return Array.from({ length: 12 }, (_, m) => flat.slice(m * 8, m * 8 + 8));
  }

  async prepareTaste(): Promise<void> {
    if (this.hasPeriod) await Promise.all([this.periodRecords(), this.requestedCalendar()]);
  }

  setTaste(taste: Taste): Promise<RedrawTiming> {
    this.taste = { ...taste };
    this.fineMap.setPeriod(this.period, this.usesPrecomputedImage());
    this.notifyLoading();
    this.periodError = undefined;
    this.periodSamplers.clear();
    this.layerImage = undefined;
    this.catData = undefined;
    if (!this.hasPeriod) return Promise.resolve({ milliseconds: 0, period: this.period, revision: this.revision });
    if (this.usesPrecomputedImage()) {
      this.data = undefined;
      this.sampler = undefined;
    } else if (this.cells && this.data) {
      this.sampler = new PointSampler(this.cells, this.data, this.period, this.taste);
      if (this.mapLayer === 'why-not') this.catData = this.buildWhyNotTextures(this.cells, this.data);
      else if (this.mapLayer !== 'nice') this.layerImage = this.buildLayerImage(this.cells, this.data, this.mapLayer);
      return this.requestFrame();
    }
    this.revision++;
    this.map.triggerRepaint();
    this.setLoading(true);
    return this.displayPeriod(this.periodRequest);
  }

  private periodRecords(): Promise<{ cells: Cells; data: PeriodData }> {
    if (this.recordRequest) return this.recordRequest;
    const request = Promise.all([this.source.cells, this.source.load(this.period)])
      .then(([cells, data]) => ({ cells, data }))
      .catch(error => { if (this.recordRequest === request) this.recordRequest = undefined; throw error; });
    return this.recordRequest = request;
  }

  private requestedCalendar(): Promise<PeriodData> | undefined {
    return this.yearRequested && this.isClimate() ? this.source.load({ kind: 'year' }) : undefined;
  }

  private async displayPeriod(request: number): Promise<RedrawTiming> {
    const precomputed = this.usesPrecomputedImage();
    try {
      if (precomputed) {
        const image = this.scoreImage ?? await this.source.scoreImage(this.period);
        if (request !== this.periodRequest || this.destroyed) return { milliseconds: 0, period: this.period, revision: this.revision };
        if (!this.usesPrecomputedImage()) return this.displayPeriod(request);
        if (!image) throw new Error('The default weather map is unavailable for this period');
        this.scoreImage = image;
        this.layerImage = undefined;
        this.catData = undefined;
        this.data = undefined;
        this.sampler = undefined;
      } else {
        const [{ cells, data }] = await Promise.all([this.periodRecords(), this.requestedCalendar()]);
        if (request !== this.periodRequest || this.destroyed) return { milliseconds: 0, period: this.period, revision: this.revision };
        if (this.usesPrecomputedImage()) return this.displayPeriod(request);
        this.cells = cells;
        this.data = data;
        this.sampler = new PointSampler(cells, data, this.period, this.taste);
        this.periodSamplers.set(periodKey(this.period), this.sampler);
        this.catData = this.mapLayer === 'why-not' ? this.buildWhyNotTextures(cells, data) : undefined;
        this.layerImage = this.mapLayer !== 'nice' && this.mapLayer !== 'why-not' ? this.buildLayerImage(cells, data, this.mapLayer) : undefined;
      }
      this.setLoading(false);
      return await this.requestFrame();
    } catch (error) {
      if (request !== this.periodRequest || this.destroyed) return { milliseconds: 0, period: this.period, revision: this.revision };
      if (precomputed !== this.usesPrecomputedImage()) return this.displayPeriod(request);
      this.periodError = error as Error;
      this.setLoading(false);
      for (const frame of this.pending.splice(0)) frame.reject(error as Error);
      throw error;
    }
  }

  private getCellMeans(cells: Cells, data: PeriodData): CellMeans {
    if (this.cellMeansCache && this.cellMeansCache.data === data) return this.cellMeansCache;
    const cellCount = cells.count;
    const sun14 = new Float32Array(cellCount);
    const shade15 = new Float32Array(cellCount);
    const eve21 = new Float32Array(cellCount);
    const rain = new Float32Array(cellCount);
    const wind = new Float32Array(cellCount);
    const dew = new Float32Array(cellCount);
    for (const group of data.groups) {
      const w = group.weight / group.dayCount;
      const samples = group.records.samples;
      const bytes = group.records.bytes;
      for (let cell = 0; cell < cellCount; cell++) {
        let s14 = 0, sh15 = 0, e21 = 0, rn = 0, wn = 0, dw = 0;
        for (let d = group.firstDay; d < group.firstDay + group.dayCount; d++) {
          const day = decodeDay(bytes, (cell * samples + d) * 15);
          s14 += day.feelsInSun[2];
          sh15 += day.feelsInShade[1];
          e21 += day.feelsInShade[3];
          rn += day.rainMm;
          wn += day.windKmh;
          dw += day.dewPoint;
        }
        sun14[cell] += s14 * w;
        shade15[cell] += sh15 * w;
        eve21[cell] += e21 * w;
        rain[cell] += rn * w;
        wind[cell] += wn * w;
        dew[cell] += dw * w;
      }
    }
    return this.cellMeansCache = { data, sun14, shade15, eve21, rain, wind, dew };
  }

  /** Builds two one-hot RGBA8 grids (Cold/Hot/Rain/Wind and Muggy/Nice/LandMask) for exact, phantom-free categorical rendering. */
  private buildWhyNotTextures(cells: Cells, data: PeriodData): CategoryTextures {
    const { sun14, shade15, eve21, rain, wind, dew } = this.getCellMeans(cells, data);
    const offsetArrays = data.groups.map(group => ({ bytes: data.offsets.get(group.month)!, weight: group.weight }));
    const a = new Uint8Array(1440 * 721 * 4);
    const b = new Uint8Array(1440 * 721 * 4);
    const taste = this.taste;
    for (let row = 0; row <= 600; row++) {
      const cellRow = Math.min(179, row >> 2) * 360;
      const rowStart = row * 1440;
      for (let col = 0; col < 1440; col++) {
        const idx = rowStart + col;
        let offset = 0;
        let sea = false;
        for (let g = 0; g < offsetArrays.length; g++) {
          const byte = offsetArrays[g].bytes[idx];
          if (byte === 255) { sea = true; break; }
          offset += ((byte - 128) * 0.1) * offsetArrays[g].weight;
        }
        if (sea) continue;
        const cell = cells.ordinals[cellRow + (col >> 2)];
        const cScore = Math.min(readCurve(COLD_GRADE_BY_FEELS_IN_SUN, sun14[cell] + offset - taste.warmShift), readCurve(EVENING_GRADE_BY_FEELS_AT_21, eve21[cell] + offset - taste.eveningShift));
        const hScore = readCurve(HEAT_GRADE_BY_FEELS_IN_SHADE, shade15[cell] + offset + taste.heatShift);
        const rScore = readCurve(RAIN_FACTOR_BY_MM, rain[cell] * taste.rainScale) * 100;
        const wScore = readCurve(WIND_FACTOR_BY_KMH, wind[cell] - taste.windShift) * 100;
        const mScore = readCurve(HUMIDITY_FACTOR_BY_DEW_POINT, dew[cell] - taste.humidityShift) * 100;
        const minScore = Math.min(cScore, hScore, rScore, wScore, mScore);
        const px = idx * 4;
        b[px + 2] = 255; // land mask
        if (minScore >= 60) b[px + 1] = 255; // Nice
        else if (cScore === minScore) a[px] = 255; // Cold
        else if (hScore === minScore) a[px + 1] = 255; // Hot
        else if (rScore === minScore) a[px + 2] = 255; // Rain
        else if (wScore === minScore) a[px + 3] = 255; // Wind
        else b[px] = 255; // Muggy
      }
    }
    return { a, b };
  }

  private buildLayerImage(cells: Cells, data: PeriodData, layer: Exclude<MapLayer, 'nice' | 'why-not'>): ScoreImage {
    const { sun14, eve21, rain, wind, dew } = this.getCellMeans(cells, data);
    const offsetArrays = data.groups.map(group => ({ bytes: data.offsets.get(group.month)!, weight: group.weight }));
    const out = new Uint8Array(1440 * 721).fill(255);
    for (let row = 0; row <= 600; row++) {
      const cellRow = Math.min(179, row >> 2) * 360;
      const rowStart = row * 1440;
      for (let col = 0; col < 1440; col++) {
        const idx = rowStart + col;
        let offset = 0;
        let sea = false;
        for (let g = 0; g < offsetArrays.length; g++) {
          const byte = offsetArrays[g].bytes[idx];
          if (byte === 255) { sea = true; break; }
          offset += ((byte - 128) * 0.1) * offsetArrays[g].weight;
        }
        if (sea) continue;
        const cell = cells.ordinals[cellRow + (col >> 2)];
        let encoded = 0;
        if (layer === 'warmth') encoded = quantiseToScoreBand(sun14[cell] + offset, [8, 14, 18, 23, 28]);
        else if (layer === 'evening') encoded = quantiseToScoreBand(eve21[cell] + offset, [6, 11, 15, 19, 24]);
        else if (layer === 'rain') encoded = quantiseToScoreBand(rain[cell], [0.2, 0.5, 1.5, 3, 6]);
        else if (layer === 'wind') encoded = quantiseToScoreBand(wind[cell], [8, 14, 20, 26, 34]);
        else encoded = quantiseToScoreBand(dew[cell], [8, 13, 17, 20, 23]);
        out[idx] = Math.max(0, Math.min(100, Math.round(encoded)));
      }
    }
    return { bytes: out };
  }

  private activeBandColours(): number[] {
    const raw = this.mapLayer === 'nice' ? bands.map(b => b.colour) : LAYER_PALETTES[this.mapLayer];
    return raw.flatMap((hex, idx) => {
      if (this.hoverBand !== null) {
        return premultipliedRgba(idx === this.hoverBand ? hex : MUTED_BAND_HEX);
      }
      if (this.bandFilter !== null) {
        const dimmed = this.bandFilter.mode === 'min' ? idx < this.bandFilter.band : idx !== this.bandFilter.band;
        return premultipliedRgba(dimmed ? MUTED_BAND_HEX : hex);
      }
      return premultipliedRgba(hex);
    });
  }

  judgePoint(latitude: number, longitude: number, period?: Period): PointVerdict | null {
    if (this.loadState || this.destroyed) return null;
    const selectedPeriod = period ?? this.period;
    if (this.isDefaultTaste() && selectedPeriod.kind !== 'forecast-days' && this.mapLayer === 'nice') {
      if (this.isClimate(selectedPeriod) && this.fineMap.loadingAtZoom) return null;
      if (this.isClimate(selectedPeriod) && this.fineMap.activeAtZoom) {
        if (!this.namedPointIndices([{latitude, longitude}]).length) return this.defaultPlaces.judge(latitude, longitude, selectedPeriod, true);
        this.fineMap.preparePoint(latitude, longitude);
        const numbers = this.fineMap.numbers(latitude, longitude, selectedPeriod);
        const facts = this.defaultPlaces.judge(latitude, longitude, selectedPeriod, true);
        return numbers && facts ? {...facts, ...numbers} : facts;
      }
      this.namedPlaces.prepare([{ latitude, longitude }], selectedPeriod);
      if (this.namedPlaces.pending(latitude, longitude, selectedPeriod)) return null;
      const named = this.namedPlaces.numbers(latitude, longitude, selectedPeriod);
      if (named && this.isClimate(selectedPeriod)) return this.namedPlaces.judge(latitude, longitude, selectedPeriod);
      if (named && periodKey(selectedPeriod) !== periodKey(this.period)) return named;
      if (periodKey(selectedPeriod) !== periodKey(this.period)) {
        if (this.isClimate() || this.isClimate(selectedPeriod)) return null;
        this.defaultPlaces.judge(latitude, longitude, this.period);
        return this.defaultPlaces.cached(latitude, longitude, selectedPeriod);
      }
      return this.defaultPlaces.judge(latitude, longitude, selectedPeriod);
    }
    if (!period) return this.sampler?.judge(latitude, longitude) ?? null;
    if (!this.cells) return null;
    const key = periodKey(period);
    let sampler = this.periodSamplers.get(key);
    if (!sampler) {
      const data = this.source.loaded(period);
      if (!data) return null;
      sampler = new PointSampler(this.cells, data, period, this.taste);
      this.periodSamplers.set(key, sampler);
    }
    return sampler.judge(latitude, longitude);
  }

  pointLoading(latitude: number, longitude: number, period: Period = this.period): boolean {
    if (this.isDefaultTaste() && this.isClimate(period) && this.fineMap.loadingAtZoom) return true;
    if (this.isDefaultTaste() && this.isClimate(period) && this.fineMap.activeAtZoom) {
      const factsLoading = this.defaultPlaces.loading(period, latitude, longitude);
      return factsLoading || Boolean(this.namedPointIndices([{latitude, longitude}]).length && this.fineMap.pointLoading(latitude, longitude));
    }
    return this.isDefaultTaste() && (this.namedPlaces.pendingJudgement(latitude, longitude, period) || this.defaultPlaces.loading(period, latitude, longitude));
  }

  scorePoints(points: readonly Point[], scope?: 'all'): Float32Array {
    if (this.usesPrecomputedImage()) {
      if (this.isClimate() && this.fineMap.activeAtZoom) {
        const scores = this.overviewScores(points);
        points.forEach((point, index) => {
          const numbers = this.fineMap.numbers(point.latitude, point.longitude);
          if (numbers) scores[index] = numbers.meanScore;
        });
        return scores;
      }
      const visible = this.namedPointIndices(points, scope);
      this.namedPlaces.prepare(visible.map(index => points[index]), this.period);
      if (this.namedPlaces.enabled || visible.some(index => this.namedPlaces.pending(points[index].latitude, points[index].longitude, this.period))) {
        if (scope === 'all' && visible.some(index => this.namedPlaces.pending(points[index].latitude, points[index].longitude, this.period))) return new Float32Array(points.length).fill(NaN);
        const scores = this.overviewScores(points);
        visible.forEach(index => {
          const point = points[index];
          const named = this.namedPlaces.numbers(point.latitude, point.longitude, this.period);
          if (named) scores[index] = named.meanScore;
          else if (this.namedPlaces.pending(point.latitude, point.longitude, this.period)) scores[index] = NaN;
        });
        return scores;
      }
    }
    return this.overviewScores(points);
  }

  private namedPointIndices(points: readonly Point[], scope?: 'all'): number[] {
    const bounds = this.map.getBounds(), width = bounds.getEast() - bounds.getWest();
    return points.flatMap((point, index) => scope === 'all' || point.latitude >= bounds.getSouth() && point.latitude <= bounds.getNorth()
      && (width >= 360 || ((point.longitude - bounds.getWest()) % 360 + 360) % 360 <= width) ? [index] : []);
  }

  private overviewScores(points: readonly Point[]): Float32Array {
    if (this.usesPrecomputedImage() && this.scoreImage && !this.data && !this.destroyed) {
      return Float32Array.from(points, point => readMapPoint(this.scoreImage!.bytes, point.latitude, point.longitude));
    }
    const gl = this.gl;
    if (!this.data || this.mapLayer !== 'nice' || !gl || !this.fineScores || this.gpuRevision !== this.revision || this.drawnRevision !== this.revision || this.destroyed) {
      return Float32Array.from(points, point => this.sampler?.judge(point.latitude, point.longitude)?.meanScore ?? NaN);
    }
    this.readScores();
    return Float32Array.from(points, point => readMapPoint(this.fineScoreReadback!, point.latitude, point.longitude, 4));
  }

  private readScores(): void {
    if (this.readbackRevision === this.drawnRevision) return;
    const gl = this.gl!;
    this.fineScoreReadback ??= new Float32Array(1440 * 721 * 4);
    const previous = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.framebuffer!);
    gl.readPixels(0, 0, 1440, 721, gl.RGBA, gl.FLOAT, this.fineScoreReadback);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previous);
    this.readbackRevision = this.drawnRevision;
  }

  countPoints(points: readonly Point[], scope?: 'all'): Float32Array {
    const counts = new Float32Array(points.length * 3).fill(NaN);
    const visible = this.namedPointIndices(points, scope);
    if (this.usesPrecomputedImage()) this.namedPlaces.prepare(visible.map(index => points[index]), this.period);
    if (this.sampler && !this.destroyed) visible.forEach(ordinal => {
      const point = points[ordinal];
      const verdict = this.sampler!.judge(point.latitude, point.longitude);
      if (verdict) counts.set([verdict.niceDayCount, verdict.perfectDayCount, verdict.awfulDayCount], ordinal * 3);
    });
    if (this.usesPrecomputedImage()) visible.forEach(index => {
      const point = points[index];
      const named = this.namedPlaces.numbers(point.latitude, point.longitude, this.period);
      if (named) counts.set([named.niceDayCount, named.perfectDayCount, named.awfulDayCount], index * 3);
      else if (this.namedPlaces.pending(point.latitude, point.longitude, this.period)) counts.fill(NaN, index * 3, index * 3 + 3);
    });
    if (this.isDefaultTaste() && this.isClimate() && this.fineMap.activeAtZoom) points.forEach((point, index) => {
      const numbers = this.fineMap.numbers(point.latitude, point.longitude);
      if (numbers) counts.set([numbers.niceDayCount, numbers.perfectDayCount, numbers.awfulDayCount], index * 3);
    });
    return counts;
  }

  private requestFrame(): Promise<RedrawTiming> {
    if (this.destroyed) return Promise.reject(new Error('Weather engine has been destroyed'));
    this.revision++;
    const started = performance.now();
    const result = new Promise<RedrawTiming>((resolve, reject) => this.pending.push({ started, resolve, reject }));
    this.map.triggerRepaint();
    return result;
  }

  private onAdd(context: WebGLRenderingContext | WebGL2RenderingContext): void {
    if (!(context instanceof WebGL2RenderingContext)) throw new Error('Nice Weather v6 needs WebGL2');
    const gl = this.gl = context;
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('Nice Weather v6 needs WebGL2 floating-point render targets');
    this.programs = {
      score: compileProgram(gl, fullscreenVertex, scoringFragment),
      resolve: compileProgram(gl, fullscreenVertex, resolveFragment),
      prepFine: compileProgram(gl, fullscreenVertex, prepFineFragment),
      prepCoarse: compileProgram(gl, fullscreenVertex, prepCoarseFragment),
      map: compileProgram(gl, mapVertex, mapFragment),
      catMap: compileProgram(gl, mapVertex, categoricalMapFragment),
    };
    this.quad = gl.createVertexArray()!;
    gl.bindVertexArray(this.quad);
    const buffer = gl.createBuffer()!;
    this.resources.buffers.push(buffer);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    this.framebuffer = gl.createFramebuffer()!;
    this.map.triggerRepaint();
  }

  private texture(target: number): WebGLTexture {
    const gl = this.gl!;
    const texture = gl.createTexture()!;
    this.resources.textures.push(texture);
    gl.bindTexture(target, texture);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  private uploadData(): void {
    const gl = this.gl!, cells = this.cells!, data = this.data!;
    const rows = Math.ceil(cells.count / CELL_TEXTURE_WIDTH);
    gl.activeTexture(gl.TEXTURE0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    if (!this.ordinals) {
      this.ordinals = this.texture(gl.TEXTURE_2D);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16UI, 360, 180, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, cells.ordinals);
      this.offsets = this.texture(gl.TEXTURE_2D_ARRAY);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8UI, 1440, 721, 12);
      this.scores = this.texture(gl.TEXTURE_2D_ARRAY);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA32F, CELL_TEXTURE_WIDTH, rows * SHIFT_LEVELS, 48);
      this.fineScores = this.texture(gl.TEXTURE_2D);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 1440, 721);
    }
    for (const [month, bytes] of data.offsets) {
      if (this.uploadedOffsets.has(month)) continue;
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.offsets!);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, month - 1, 1440, 721, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, bytes);
      this.uploadedOffsets.add(month);
    }
    for (const { records } of data.groups) {
      if (this.recordTextures.has(records)) continue;
      const padded = new Uint8Array(CELL_TEXTURE_WIDTH * rows * records.samples * 16);
      for (let cell = 0; cell < cells.count; cell++) {
        for (let day = 0; day < records.samples; day++) {
          const source = (cell * records.samples + day) * 15;
          const target = ((Math.floor(cell / CELL_TEXTURE_WIDTH) * records.samples + day) * CELL_TEXTURE_WIDTH + cell % CELL_TEXTURE_WIDTH) * 16;
          padded.set(records.bytes.subarray(source, source + 15), target);
        }
      }
      const texture = this.texture(gl.TEXTURE_2D);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, CELL_TEXTURE_WIDTH * 4, rows * records.samples, 0, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, padded);
      this.recordTextures.set(records, texture);
    }
  }

  private recount(): void {
    const gl = this.gl!, programs = this.programs!, cells = this.cells!, data = this.data!;
    this.uploadData();
    const rows = Math.ceil(cells.count / CELL_TEXTURE_WIDTH);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer!);
    gl.viewport(0, 0, CELL_TEXTURE_WIDTH, rows * SHIFT_LEVELS);
    gl.useProgram(programs.score);
    const scoreUniform = (name: string) => gl.getUniformLocation(programs.score, name);
    gl.uniform1i(scoreUniform('u_records'), 0);
    gl.uniform1i(scoreUniform('u_cell_rows'), rows);
    gl.uniform1i(scoreUniform('u_cell_count'), cells.count);
    const taste = this.taste;
    gl.uniform4f(scoreUniform('u_thermal_taste'), taste.warmShift, taste.heatShift, taste.eveningShift, taste.humidityShift);
    gl.uniform2f(scoreUniform('u_weather_taste'), taste.windShift, taste.rainScale);
    for (let groupIndex = 0; groupIndex < data.groups.length; groupIndex++) {
      const group = data.groups[groupIndex];
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.recordTextures.get(group.records)!);
      gl.uniform1i(scoreUniform('u_samples'), group.records.samples);
      gl.uniform1i(scoreUniform('u_first_day'), group.firstDay);
      gl.uniform1i(scoreUniform('u_day_count'), group.dayCount);
      for (let pack = 0; pack < 4; pack++) gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + pack, this.scores!, 0, groupIndex * 4 + pack);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2, gl.COLOR_ATTACHMENT3]);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    for (let pack = 1; pack < 4; pack++) gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + pack, null, 0, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.viewport(0, 0, 1440, 721);
    gl.useProgram(programs.resolve);
    const resolveUniform = (name: string) => gl.getUniformLocation(programs.resolve, name);
    this.bindTexture(programs.resolve, 'u_scores', 0, gl.TEXTURE_2D_ARRAY, this.scores!);
    this.bindTexture(programs.resolve, 'u_offsets', 1, gl.TEXTURE_2D_ARRAY, this.offsets!);
    this.bindTexture(programs.resolve, 'u_cell_ordinals', 2, gl.TEXTURE_2D, this.ordinals!);
    gl.uniform1i(resolveUniform('u_cell_rows'), rows);
    gl.uniform1i(resolveUniform('u_month_count'), data.groups.length);
    gl.uniform1iv(resolveUniform('u_month_layers'), data.groups.map(group => group.month - 1));
    gl.uniform1iv(resolveUniform('u_day_counts'), data.groups.map(group => group.dayCount));
    gl.uniform1i(resolveUniform('u_single_day'), this.period.kind === 'forecast-day' ? 1 : 0);
    gl.uniform1fv(resolveUniform('u_weights'), data.groups.map(group => group.weight));
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fineScores!, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  private bindTexture(program: WebGLProgram, uniform: string, unit: number, target: number, texture: WebGLTexture): void {
    const gl = this.gl!;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, texture);
    gl.uniform1i(gl.getUniformLocation(program, uniform), unit);
  }

  private linearTexture(): WebGLTexture {
    const gl = this.gl!;
    const texture = gl.createTexture()!;
    this.resources.textures.push(texture);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  /** Precomputes RG16F fine-delta (1440x721) and coarse-centre (360x181) textures once per grid change
   *  so every pan/zoom frame runs exact 4x4 cubic B-spline interpolation in 8 hardware GL_LINEAR fetches. */
  private prepSplineTextures(source: WebGLTexture, scale: number, round: boolean): void {
    const gl = this.gl!, programs = this.programs!;
    if (!this.fineDeltaTex) {
      this.fineDeltaTex = this.linearTexture();
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG16F, 1440, 721);
      this.coarseGridTex = this.linearTexture();
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG16F, 360, 181);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer!);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);

    gl.viewport(0, 0, 1440, 721);
    gl.useProgram(programs.prepFine);
    this.bindTexture(programs.prepFine, 'u_grid', 0, gl.TEXTURE_2D, source);
    gl.uniform1f(gl.getUniformLocation(programs.prepFine, 'u_grid_scale'), scale);
    gl.uniform1i(gl.getUniformLocation(programs.prepFine, 'u_round_scores'), round ? 1 : 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fineDeltaTex!, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.viewport(0, 0, 360, 181);
    gl.useProgram(programs.prepCoarse);
    this.bindTexture(programs.prepCoarse, 'u_grid', 0, gl.TEXTURE_2D, source);
    gl.uniform1f(gl.getUniformLocation(programs.prepCoarse, 'u_grid_scale'), scale);
    gl.uniform1i(gl.getUniformLocation(programs.prepCoarse, 'u_round_scores'), round ? 1 : 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.coarseGridTex!, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  private render(input: CustomRenderMethodInput): void {
    if (!this.gl || !this.programs || !this.quad || this.destroyed) return;
    const isCat = this.mapLayer === 'why-not';
    const customLayer = this.mapLayer !== 'nice' && !isCat ? this.layerImage : undefined;
    const image = customLayer ?? (!isCat && this.usesPrecomputedImage() && !this.data ? this.scoreImage : undefined);
    const ready = isCat ? Boolean(this.catData) : Boolean(image || this.cells && this.data);
    if (!ready && !this.displayedGrid) return;
    const gl = this.gl;
    const framebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const viewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const states = [gl.BLEND, gl.DEPTH_TEST, gl.STENCIL_TEST, gl.SCISSOR_TEST].map(capability => [capability, gl.isEnabled(capability)] as const);
    gl.bindVertexArray(this.quad);
    for (const [capability] of states) gl.disable(capability);
    const needsRecount = ready && this.drawnRevision !== this.revision;
    try {
      let sourceChanged = false;
      if (isCat && this.catData) {
        if (this.uploadedCatData !== this.catData) {
          gl.activeTexture(gl.TEXTURE0);
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
          this.catTexA ??= this.linearTexture();
          gl.bindTexture(gl.TEXTURE_2D, this.catTexA);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1440, 721, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.catData.a);
          this.catTexB ??= this.linearTexture();
          gl.bindTexture(gl.TEXTURE_2D, this.catTexB);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1440, 721, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.catData.b);
          this.uploadedCatData = this.catData;
        }
        this.displayedGrid = { kind: 'cat' };
      } else {
        if (this.data && !customLayer && !isCat && this.gpuRevision !== this.revision) {
          this.recount();
          this.gpuRevision = this.revision;
          sourceChanged = true;
        }
        if (customLayer && this.uploadedLayerImage !== customLayer) {
          gl.activeTexture(gl.TEXTURE0);
          this.layerTexture ??= this.texture(gl.TEXTURE_2D);
          gl.bindTexture(gl.TEXTURE_2D, this.layerTexture);
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1440, 721, 0, gl.RED, gl.UNSIGNED_BYTE, customLayer.bytes);
          this.uploadedLayerImage = customLayer;
          sourceChanged = true;
        } else if (!customLayer && image && this.uploadedImage !== image) {
          gl.activeTexture(gl.TEXTURE0);
          this.imageTexture ??= this.texture(gl.TEXTURE_2D);
          gl.bindTexture(gl.TEXTURE_2D, this.imageTexture);
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1440, 721, 0, gl.RED, gl.UNSIGNED_BYTE, image.bytes);
          this.uploadedImage = image;
          sourceChanged = true;
        }
        if (ready) {
          this.displayedGrid = customLayer
            ? { kind: 'scalar', source: this.layerTexture!, scale: 255, round: true }
            : { kind: 'scalar', source: image ? this.imageTexture! : this.fineScores!, scale: image ? 255 : 1, round: Boolean(image) };
        }
        if (this.displayedGrid?.kind === 'scalar') {
          if (sourceChanged || this.preppedSource?.texture !== this.displayedGrid.source || this.preppedSource.revision !== this.revision) {
            this.prepSplineTextures(this.displayedGrid.source, this.displayedGrid.scale, this.displayedGrid.round);
            this.preppedSource = { texture: this.displayedGrid.source, revision: this.revision };
          }
        }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
      if (states.find(([capability]) => capability === gl.DEPTH_TEST)?.[1]) gl.enable(gl.DEPTH_TEST);
      const activeColours = this.activeBandColours();
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      if (this.displayedGrid?.kind === 'cat') {
        const program = this.programs.catMap;
        gl.useProgram(program);
        this.bindTexture(program, 'u_cat_a', 0, gl.TEXTURE_2D, this.catTexA!);
        this.bindTexture(program, 'u_cat_b', 1, gl.TEXTURE_2D, this.catTexB!);
        gl.uniformMatrix4fv(gl.getUniformLocation(program, 'u_matrix'), false, input.defaultProjectionData.mainMatrix);
        gl.uniform4fv(gl.getUniformLocation(program, 'u_band_colours'), activeColours);
        gl.uniform4fv(gl.getUniformLocation(program, 'u_land_colour'), this.landColour);
        gl.uniform1f(gl.getUniformLocation(program, 'u_edge_pixels'), this.edgePixels);
        gl.uniform1f(gl.getUniformLocation(program, 'u_world_offset'), 0);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      } else if (this.displayedGrid?.kind === 'scalar') {
        const program = this.programs.map;
        gl.useProgram(program);
        this.bindTexture(program, 'u_fine_delta', 0, gl.TEXTURE_2D, this.fineDeltaTex!);
        this.bindTexture(program, 'u_coarse_grid', 1, gl.TEXTURE_2D, this.coarseGridTex!);
        gl.uniformMatrix4fv(gl.getUniformLocation(program, 'u_matrix'), false, input.defaultProjectionData.mainMatrix);
        gl.uniform4fv(gl.getUniformLocation(program, 'u_band_colours'), activeColours);
        gl.uniform4fv(gl.getUniformLocation(program, 'u_land_colour'), this.landColour);
        gl.uniform1f(gl.getUniformLocation(program, 'u_edge_pixels'), this.edgePixels);
        gl.uniform1f(gl.getUniformLocation(program, 'u_overview_smoothing'), 1 - Math.min(1, Math.max(0, (this.map.getZoom() - 2.5) / 2.5)));
        gl.uniform1f(gl.getUniformLocation(program, 'u_world_offset'), 0);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        if (this.mapLayer === 'nice') this.fineMap.render(gl, input, activeColours, this.landColour, this.edgePixels);
      }
      if (needsRecount) {
        this.drawnRevision = this.revision;
        this.completeFrame(this.pending.splice(0), this.revision, this.period);
      }
    } catch (error) {
      for (const pending of this.pending.splice(0)) pending.reject(error as Error);
      throw error;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
      for (const [capability, enabled] of states) if (enabled) gl.enable(capability); else gl.disable(capability);
      gl.bindVertexArray(null);
    }
  }

  private completeFrame(pending: PendingFrame[], revision: number, period: Period, clearedImageStarted?: number): void {
    const gl = this.gl!;
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
    gl.flush();
    const check = () => {
      if (this.destroyed) {
        for (const frame of pending) frame.reject(new Error('Weather engine has been destroyed'));
        return;
      }
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) { requestAnimationFrame(check); return; }
      gl.deleteSync(fence);
      if (status === gl.WAIT_FAILED) {
        for (const frame of pending) frame.reject(new Error('Weather GPU frame failed'));
        return;
      }
      const finished = performance.now();
      for (const frame of pending) frame.resolve({ milliseconds: finished - frame.started, period, revision });
      const started = pending[pending.length - 1]?.started ?? clearedImageStarted;
      if (started !== undefined && revision === this.revision && !this.periodError) this.options.onRedraw?.({ milliseconds: finished - started, period, revision });
    };
    requestAnimationFrame(check);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.defaultPlaces.destroy();
    this.namedPlaces.destroy();
    this.fineMap.destroy(this.gl);
    for (const frame of this.pending.splice(0)) frame.reject(new Error('Weather engine has been destroyed'));
    const gl = this.gl;
    if (!gl) return;
    for (const texture of this.resources.textures) gl.deleteTexture(texture);
    for (const buffer of this.resources.buffers) gl.deleteBuffer(buffer);
    if (this.programs) for (const program of Object.values(this.programs)) gl.deleteProgram(program);
    if (this.quad) gl.deleteVertexArray(this.quad);
    if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
    this.recordTextures.clear();
    this.fineScoreReadback = undefined;
  }
}

function premultipliedRgba(colour: string): number[] {
  const channel = (index: number) => parseInt(colour.slice(1 + index * 2, 3 + index * 2), 16) / 255;
  const opacity = channel(3);
  return [channel(0) * opacity, channel(1) * opacity, channel(2) * opacity, opacity];
}

function compileProgram(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const program = gl.createProgram()!;
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'Weather shader compilation failed');
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.bindAttribLocation(program, 0, 'a_position');
  gl.bindAttribLocation(program, 1, 'a_score');
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'Weather shader linking failed');
  return program;
}
