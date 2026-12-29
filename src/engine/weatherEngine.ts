// Written by AI on 2026.10.17 by model gpt-6.1-sol.
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl';
import { bands } from '../palette';
import type { BandFilter, EngineOptions, InspectedDay, MapLayer, Period, Point, PointVerdict, RedrawTiming, WeatherEngine } from './index';
import { DEFAULT_TASTE, HUMIDITY_FACTOR_BY_DEW_POINT, RAIN_FACTOR_BY_MM, WIND_FACTOR_BY_KMH, decodeDay, readCurve, type Taste } from './taste';
import { WeatherData, isForecastPeriod, type Cells, type PeriodData, type Records, type ScoreImage } from './data';
import type { ReasonImage } from './reasonImages';
import { PointSampler, inspectPeriodPoint, readMapPoint } from './sampling';
import { DefaultPlaces } from './defaultPlaces';
import { NamedPlaces } from './namedPlaces';
import { FineMap } from './fineMap';
import { CELL_TEXTURE_WIDTH, SHIFT_LEVELS, fullscreenVertex, scoringFragment, resolveFragment, prepFineFragment, prepCoarseFragment, prepOffsetFragment, mapVertex, mapFragment, physicalMapFragment } from './shaders';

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

const LAYER_MODE_ID: Record<Exclude<MapLayer, 'nice'>, number> = {
  'why-not': 1, warmth: 2, evening: 3, rain: 4, wind: 5, humidity: 6,
};

type PendingFrame = { started: number; resolve: (timing: RedrawTiming) => void; reject: (error: Error) => void };
type Programs = { score: WebGLProgram; resolve: WebGLProgram; prepFine: WebGLProgram; prepCoarse: WebGLProgram; prepOffset: WebGLProgram; map: WebGLProgram; physMap: WebGLProgram };
type PhysicalGrid = Readonly<{ data: PeriodData; tasteKey: string; texA: Float32Array; texB: Float32Array; texC: Float32Array }>;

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
  private physGrid?: PhysicalGrid;
  private uploadedPhysGrid?: PhysicalGrid;
  private physTexA?: WebGLTexture;
  private physTexB?: WebGLTexture;
  private physTexC?: WebGLTexture;
  private fineOffsetTex?: WebGLTexture;
  private preppedOffsetData?: PeriodData;
  private fineDeltaTex?: WebGLTexture;
  private coarseGridTex?: WebGLTexture;
  private preppedSource?: { texture: WebGLTexture; revision: number };
  private displayedGrid?: { kind: 'scalar'; source: WebGLTexture; scale: number; round: boolean } | { kind: 'physical' };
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

  /** Whether default town-level data (NamedPlaces / DefaultPlaces / FineMap) governs place judgements and pill counts.
   *  Independent of `mapLayer` so switching Nice days <-> Limiting factor never changes a town's nice-day count. */
  private usesDefaultPlaceData(period: Period = this.period): boolean {
    return this.isDefaultTaste() && period.kind !== 'forecast-days';
  }

  private usesPrecomputedImage(): boolean {
    return this.usesDefaultPlaceData() && this.mapLayer === 'nice';
  }

  get loading(): boolean { return this.loadState || (this.usesDefaultPlaceData() && this.defaultPlaces.loading(this.period)); }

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
    this.fineMap.setPeriod(this.period, this.usesDefaultPlaceData());
    this.data = undefined;
    this.sampler = undefined;
    this.scoreImage = undefined;
    this.physGrid = undefined;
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

  async preparePeriodRecords(period: Period): Promise<void> {
    const [cells] = await Promise.all([this.source.cells, this.source.load(period)]);
    this.cells = cells;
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
    this.fineMap.setPeriod(this.period, this.usesDefaultPlaceData());
    if (!this.hasPeriod) return;
    if (layer === 'nice' && this.usesPrecomputedImage() && this.scoreImage) {
      await this.requestFrame();
      return;
    }
    if (this.cells && this.data && layer !== 'nice') {
      this.physGrid = this.buildPhysicalGrid(this.cells, this.data);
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

  inspectPointYear(latitude: number, longitude: number): readonly (readonly InspectedDay[] | null)[] | null {
    if (!this.cells || this.destroyed) return null;
    const full = this.source.loaded({ kind: 'year' });
    if (full) {
      const flat = inspectPeriodPoint(latitude, longitude, this.cells, full, this.taste);
      if (flat && flat.length === 96) return Array.from({ length: 12 }, (_, m) => flat.slice(m * 8, m * 8 + 8));
    }
    let anyLoaded = false;
    const months = Array.from({ length: 12 }, (_, index) => {
      const data = this.source.loaded({ kind: 'month', month: (index + 1) as 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 });
      if (!data) return null;
      const days = inspectPeriodPoint(latitude, longitude, this.cells!, data, this.taste);
      if (days?.length) anyLoaded = true;
      return days;
    });
    return anyLoaded ? months : null;
  }

  async prepareTaste(): Promise<void> {
    if (this.hasPeriod) await Promise.all([this.periodRecords(), this.requestedCalendar()]);
  }

  setTaste(taste: Taste): Promise<RedrawTiming> {
    this.taste = { ...taste };
    this.fineMap.setPeriod(this.period, this.usesDefaultPlaceData());
    this.notifyLoading();
    this.periodError = undefined;
    this.periodSamplers.clear();
    if (!this.hasPeriod) return Promise.resolve({ milliseconds: 0, period: this.period, revision: this.revision });
    if (this.usesPrecomputedImage()) {
      this.data = undefined;
      this.sampler = undefined;
    } else if (this.cells && this.data) {
      this.sampler = new PointSampler(this.cells, this.data, this.period, this.taste);
      if (this.mapLayer !== 'nice') this.physGrid = this.buildPhysicalGrid(this.cells, this.data);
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
        this.physGrid = undefined;
        this.data = undefined;
        this.sampler = undefined;
      } else {
        const scorePromise = this.usesDefaultPlaceData() && !this.scoreImage ? this.source.scoreImage(this.period) : Promise.resolve(this.scoreImage ?? null);
        const [{ cells, data }, maybeImage] = await Promise.all([this.periodRecords(), scorePromise, this.requestedCalendar()]);
        if (request !== this.periodRequest || this.destroyed) return { milliseconds: 0, period: this.period, revision: this.revision };
        if (this.usesPrecomputedImage()) return this.displayPeriod(request);
        if (maybeImage) this.scoreImage = maybeImage;
        this.cells = cells;
        this.data = data;
        this.sampler = new PointSampler(cells, data, this.period, this.taste);
        this.periodSamplers.set(periodKey(this.period), this.sampler);
        this.physGrid = this.mapLayer !== 'nice' ? this.buildPhysicalGrid(cells, data) : undefined;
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

  /** Builds three tiny 360x180 RGBA16F physical & daily-factor grids (< 4 ms) for smooth GPU bicubic layers. */
  private buildPhysicalGrid(cells: Cells, data: PeriodData): PhysicalGrid {
    const taste = this.taste;
    const tasteKey = `${taste.rainScale}|${taste.windShift}|${taste.humidityShift}`;
    if (this.physGrid && this.physGrid.data === data && this.physGrid.tasteKey === tasteKey) return this.physGrid;
    const cellCount = cells.count;
    const sun14 = new Float32Array(cellCount);
    const shade15 = new Float32Array(cellCount);
    const eve21 = new Float32Array(cellCount);
    const rain = new Float32Array(cellCount);
    const wind = new Float32Array(cellCount);
    const dew = new Float32Array(cellCount);
    const rainScore = new Float32Array(cellCount);
    const windScore = new Float32Array(cellCount);
    const humScore = new Float32Array(cellCount);
    for (const group of data.groups) {
      const w = group.weight / group.dayCount;
      const samples = group.records.samples;
      const bytes = group.records.bytes;
      for (let cell = 0; cell < cellCount; cell++) {
        let s14 = 0, sh15 = 0, e21 = 0, rn = 0, wn = 0, dw = 0;
        let rs = 0, ws = 0, hs = 0;
        for (let d = group.firstDay; d < group.firstDay + group.dayCount; d++) {
          const day = decodeDay(bytes, (cell * samples + d) * 15);
          s14 += day.feelsInSun[2];
          sh15 += day.feelsInShade[1];
          e21 += day.feelsInShade[3];
          rn += day.rainMm;
          wn += day.windKmh;
          dw += day.dewPoint;
          rs += readCurve(RAIN_FACTOR_BY_MM, day.rainMm * taste.rainScale) * 100;
          ws += readCurve(WIND_FACTOR_BY_KMH, day.windKmh - taste.windShift) * 100;
          hs += readCurve(HUMIDITY_FACTOR_BY_DEW_POINT, day.dewPoint - taste.humidityShift) * 100;
        }
        sun14[cell] += s14 * w;
        shade15[cell] += sh15 * w;
        eve21[cell] += e21 * w;
        rain[cell] += rn * w;
        wind[cell] += wn * w;
        dew[cell] += dw * w;
        rainScore[cell] += rs * w;
        windScore[cell] += ws * w;
        humScore[cell] += hs * w;
      }
    }
    const texA = new Float32Array(360 * 180 * 4);
    const texB = new Float32Array(360 * 180 * 4);
    const texC = new Float32Array(360 * 180 * 4);
    for (let i = 0; i < 360 * 180; i++) {
      const c = cells.ordinals[i];
      const o = i * 4;
      texA[o] = sun14[c];
      texA[o + 1] = shade15[c];
      texA[o + 2] = eve21[c];
      texA[o + 3] = 1;
      texB[o] = rain[c];
      texB[o + 1] = wind[c];
      texB[o + 2] = dew[c];
      texB[o + 3] = 1;
      texC[o] = rainScore[c];
      texC[o + 1] = windScore[c];
      texC[o + 2] = humScore[c];
      texC[o + 3] = 1;
    }
    return this.physGrid = { data, tasteKey, texA, texB, texC };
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
    if (this.usesDefaultPlaceData(selectedPeriod)) {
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
    if (this.usesDefaultPlaceData()) {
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
    if (this.usesDefaultPlaceData() && this.scoreImage && !this.destroyed) {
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
    const useDefault = this.usesDefaultPlaceData();
    if (useDefault) this.namedPlaces.prepare(visible.map(index => points[index]), this.period);
    if (this.sampler && !this.destroyed) visible.forEach(ordinal => {
      const point = points[ordinal];
      const verdict = this.sampler!.judge(point.latitude, point.longitude);
      if (verdict) counts.set([verdict.niceDayCount, verdict.perfectDayCount, verdict.awfulDayCount], ordinal * 3);
    });
    if (useDefault) visible.forEach(index => {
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
      prepOffset: compileProgram(gl, fullscreenVertex, prepOffsetFragment),
      map: compileProgram(gl, mapVertex, mapFragment),
      physMap: compileProgram(gl, mapVertex, physicalMapFragment),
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

  private prepFineOffset(data: PeriodData): void {
    const gl = this.gl!, programs = this.programs!;
    this.uploadData();
    if (!this.fineOffsetTex) {
      this.fineOffsetTex = this.linearTexture();
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG16F, 1440, 721);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer!);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.viewport(0, 0, 1440, 721);
    gl.useProgram(programs.prepOffset);
    this.bindTexture(programs.prepOffset, 'u_offsets', 0, gl.TEXTURE_2D_ARRAY, this.offsets!);
    gl.uniform1i(gl.getUniformLocation(programs.prepOffset, 'u_month_count'), data.groups.length);
    gl.uniform1iv(gl.getUniformLocation(programs.prepOffset, 'u_month_layers'), data.groups.map(g => g.month - 1));
    gl.uniform1fv(gl.getUniformLocation(programs.prepOffset, 'u_weights'), data.groups.map(g => g.weight));
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fineOffsetTex, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    this.preppedOffsetData = data;
  }

  private render(input: CustomRenderMethodInput): void {
    if (!this.gl || !this.programs || !this.quad || this.destroyed) return;
    const isPhys = this.mapLayer !== 'nice';
    const image = this.usesDefaultPlaceData() ? this.scoreImage : undefined;
    const ready = isPhys ? Boolean(this.physGrid && this.data) : Boolean(image || this.cells && this.data);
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
      const needScoreField = !isPhys || this.mapLayer === 'why-not';
      if (needScoreField) {
        if (!image && this.data && this.gpuRevision !== this.revision) {
          this.recount();
          this.gpuRevision = this.revision;
          sourceChanged = true;
        }
        if (image && this.uploadedImage !== image) {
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
        const scoreTex = image ? this.imageTexture : (this.data ? this.fineScores : undefined);
        if (scoreTex) {
          const scoreScale = image ? 255 : 1;
          const scoreRound = Boolean(image);
          if (sourceChanged || this.preppedSource?.texture !== scoreTex || this.preppedSource.revision !== this.revision) {
            this.prepSplineTextures(scoreTex, scoreScale, scoreRound);
            this.preppedSource = { texture: scoreTex, revision: this.revision };
          }
          if (!isPhys && ready) {
            this.displayedGrid = { kind: 'scalar', source: scoreTex, scale: scoreScale, round: scoreRound };
          }
        }
      }
      if (isPhys && this.physGrid && this.data) {
        if (this.uploadedPhysGrid !== this.physGrid) {
          gl.activeTexture(gl.TEXTURE0);
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
          this.physTexA ??= this.linearTexture();
          gl.bindTexture(gl.TEXTURE_2D, this.physTexA);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 360, 180, 0, gl.RGBA, gl.FLOAT, this.physGrid.texA);
          this.physTexB ??= this.linearTexture();
          gl.bindTexture(gl.TEXTURE_2D, this.physTexB);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 360, 180, 0, gl.RGBA, gl.FLOAT, this.physGrid.texB);
          this.physTexC ??= this.linearTexture();
          gl.bindTexture(gl.TEXTURE_2D, this.physTexC);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 360, 180, 0, gl.RGBA, gl.FLOAT, this.physGrid.texC);
          this.uploadedPhysGrid = this.physGrid;
        }
        if (this.preppedOffsetData !== this.data) this.prepFineOffset(this.data);
        this.displayedGrid = { kind: 'physical' };
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
      if (states.find(([capability]) => capability === gl.DEPTH_TEST)?.[1]) gl.enable(gl.DEPTH_TEST);
      const activeColours = this.activeBandColours();
      const overviewSmoothing = 1 - Math.min(1, Math.max(0, (this.map.getZoom() - 2.5) / 2.5));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      if (this.displayedGrid?.kind === 'physical' && this.mapLayer !== 'nice') {
        const program = this.programs.physMap;
        gl.useProgram(program);
        this.bindTexture(program, 'u_fine_offset', 0, gl.TEXTURE_2D, this.fineOffsetTex!);
        this.bindTexture(program, 'u_phys_a', 1, gl.TEXTURE_2D, this.physTexA!);
        this.bindTexture(program, 'u_phys_b', 2, gl.TEXTURE_2D, this.physTexB!);
        this.bindTexture(program, 'u_phys_c', 3, gl.TEXTURE_2D, this.physTexC!);
        const hasScoreField = Boolean(this.fineDeltaTex && this.coarseGridTex && this.preppedSource);
        if (hasScoreField) {
          this.bindTexture(program, 'u_fine_delta', 4, gl.TEXTURE_2D, this.fineDeltaTex!);
          this.bindTexture(program, 'u_coarse_grid', 5, gl.TEXTURE_2D, this.coarseGridTex!);
        }
        gl.uniform1i(gl.getUniformLocation(program, 'u_has_score_field'), hasScoreField ? 1 : 0);
        gl.uniform1f(gl.getUniformLocation(program, 'u_overview_smoothing'), overviewSmoothing);
        gl.uniformMatrix4fv(gl.getUniformLocation(program, 'u_matrix'), false, input.defaultProjectionData.mainMatrix);
        gl.uniform4f(gl.getUniformLocation(program, 'u_thermal_taste'), this.taste.warmShift, this.taste.heatShift, this.taste.eveningShift, this.taste.humidityShift);
        gl.uniform2f(gl.getUniformLocation(program, 'u_weather_taste'), this.taste.windShift, this.taste.rainScale);
        gl.uniform1i(gl.getUniformLocation(program, 'u_layer_mode'), LAYER_MODE_ID[this.mapLayer]);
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
        gl.uniform1f(gl.getUniformLocation(program, 'u_overview_smoothing'), overviewSmoothing);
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
