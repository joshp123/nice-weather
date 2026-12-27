// Written by AI on 2026.10.17 by model Claude Fable 5.1; updated on 2026.12.27 by model Gemini 4 Neon.
// What the visitor is looking at, and the link that reopens it:
//   /                                              the world, next 14 days
//   /nov-mar                                       the world, November to March
//   /spain/playa-de-las-americas/2026-12-28..2027-01-03?with=morocco/agadir,spain/las-palmas
import { DEFAULT_PERIOD, periodFromWord, periodWord, samePeriod } from './periods';
import { SLIDERS, type MapLayer, type Period } from '../engine';

export type SliderId = (typeof SLIDERS)[number]['id'];
export type SliderValues = Readonly<Record<SliderId, number>>;
export type Place = Readonly<{ name: string; region: string; latitude: number; longitude: number; slug: string | null }>;
export type Camera = Readonly<{ center: readonly [number, number]; zoom: number }>;

export type AppState = Readonly<{
  period: Period;
  sliders: SliderValues;
  /** Up to 3 pinned places (index 0 is the primary place; 2 or 3 places activate comparison). */
  places: readonly Place[];
  /** Whether the 2-to-3 place comparison fills the screen or stays docked beside the live map. */
  expanded: boolean;
  /** Which map layer is drawn. */
  layer: MapLayer;
  /** Optional click-to-filter minimum band index (0..5) on the legend; null shows all bands. */
  minimumBand: number | null;
}>;

export const DEFAULT_SLIDERS: SliderValues = Object.fromEntries(SLIDERS.map(slider => [slider.id, slider.default])) as SliderValues;

export function slidersAreDefault(sliders: SliderValues): boolean {
  return SLIDERS.every(slider => sliders[slider.id] === slider.default);
}

export type LinkTarget =
  | Readonly<{ kind: 'slug'; slug: string }>
  | Readonly<{ kind: 'point'; latitude: number; longitude: number; zoom: number | null }>
  | null;

const VALID_LAYERS = new Set<MapLayer>(['nice', 'why-not', 'warmth', 'evening', 'rain', 'wind', 'humidity']);

export type ParsedLink = Readonly<{
  period: Period | null;
  sliders: Partial<SliderValues>;
  target: LinkTarget;
  withSlugs: readonly string[];
  expanded: boolean;
  layer: MapLayer | null;
}>;

export function parseLink(url: URL): ParsedLink {
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  let target: LinkTarget = null;
  let period: Period | null = null;
  const first = parts[0];
  if (first?.startsWith('@')) {
    const match = /^@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?)z)?$/.exec(first);
    if (match) target = { kind: 'point', latitude: Number(match[1]), longitude: Number(match[2]), zoom: match[3] ? Number(match[3]) : null };
    period = parts[1] ? periodFromWord(parts[1]) : null;
  } else if (first) {
    period = periodFromWord(first);
    if (!period && parts[1]) {
      target = { kind: 'slug', slug: `${first}/${parts[1]}` };
      period = periodFromWord(parts[2] ?? '');
    }
  }
  const sliders: Partial<Record<SliderId, number>> = {};
  for (const slider of SLIDERS) {
    const raw = url.searchParams.get(slider.id);
    if (raw === null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) sliders[slider.id] = Math.min(slider.max, Math.max(slider.min, value));
  }
  const withParam = url.searchParams.get('with') ?? '';
  const withSlugs = withParam.split(',').map(s => s.trim()).filter(Boolean).slice(0, 2);
  const rawLayer = url.searchParams.get('layer') as MapLayer | null;
  const layer = rawLayer && VALID_LAYERS.has(rawLayer) ? rawLayer : null;
  const expanded = url.searchParams.get('view') === 'full';
  return { period, sliders, target, withSlugs, expanded, layer };
}

export function buildLink(state: AppState, zoom: number): string {
  const word = samePeriod(state.period, DEFAULT_PERIOD) ? '' : periodWord(state.period);
  const primary = state.places[0] ?? null;
  let path = '/';
  if (primary?.slug) path = `/${primary.slug}`;
  else if (primary) path = `/@${primary.latitude},${primary.longitude},${zoom.toFixed(zoom % 1 ? 1 : 0)}z`;
  if (word) path = path === '/' ? `/${word}` : `${path}/${word}`;
  const query = new URLSearchParams();
  const extras = state.places.slice(1).map(p => p.slug ?? `@${p.latitude.toFixed(2)},${p.longitude.toFixed(2)}`);
  if (extras.length) query.set('with', extras.join(','));
  if (state.expanded && state.places.length > 1) query.set('view', 'full');
  if (state.layer !== 'nice') query.set('layer', state.layer);
  for (const slider of SLIDERS) if (state.sliders[slider.id] !== slider.default) query.set(slider.id, String(state.sliders[slider.id]));
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

const SAVED_VIEW_KEY = 'nice-weather-view-v8';
type SavedView = { period: string; camera: Camera | null; sliders?: SliderValues; places?: Place[] };

export function loadSavedView(): { period: Period | null; camera: Camera | null; sliders?: SliderValues; places?: Place[] } {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED_VIEW_KEY) ?? 'null') as SavedView | null;
    if (!saved) return { period: null, camera: null };
    return { period: periodFromWord(saved.period), camera: saved.camera, sliders: saved.sliders, places: saved.places };
  } catch {
    return { period: null, camera: null };
  }
}

export function saveView(state: AppState, camera: Camera | null): void {
  const saved: SavedView = { period: periodWord(state.period), camera, sliders: state.sliders, places: [...state.places] };
  try { localStorage.setItem(SAVED_VIEW_KEY, JSON.stringify(saved)); } catch { /* Private browsing can disable storage. */ }
}
