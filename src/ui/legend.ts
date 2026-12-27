// Written by AI on 2026.12.27 by model Gemini 4 Neon.
// Floating map legend with instant hover isolation and click-to-lock filtering on EVERY layer.
import { BANDS, type BandFilter, type MapLayer } from '../engine';
import { bands, colourOnLand } from '../palette';
import { button, el, swatch } from './dom';

export type LayerOption = Readonly<{ id: MapLayer; label: string; shortLabel: string; description: string }>;

export const LAYER_OPTIONS: readonly LayerOption[] = [
  { id: 'nice', label: 'Nice days', shortLabel: 'Nice days', description: 'Overall comfort by your taste' },
  { id: 'why-not', label: 'Limiting factor', shortLabel: 'Limiting factor', description: 'Main reason days lose points' },
  { id: 'warmth', label: 'Afternoon sun', shortLabel: 'Warmth', description: '14:00 felt temperature in sun' },
  { id: 'evening', label: 'Walk home (21:00)', shortLabel: 'Walk home', description: '21:00 felt temperature in shade' },
  { id: 'rain', label: 'Rain', shortLabel: 'Rain', description: 'Average daily rainfall (mm)' },
  { id: 'wind', label: 'Wind', shortLabel: 'Wind', description: 'Afternoon wind speed (km/h)' },
  { id: 'humidity', label: 'Dew point', shortLabel: 'Dew point', description: 'Afternoon mugginess (°C)' },
];

type LegendStop = Readonly<{ label: string; colour: string }>;

const NON_NICE_STOPS: Record<Exclude<MapLayer, 'nice'>, readonly LegendStop[]> = {
  'why-not': [
    { label: 'Cold', colour: '#8fb5d9' },
    { label: 'Hot', colour: '#ef9a6c' },
    { label: 'Rain', colour: '#6d87d8' },
    { label: 'Wind', colour: '#58b8b0' },
    { label: 'Muggy', colour: '#be84c7' },
    { label: 'Nice', colour: '#f7c948' },
  ],
  warmth: [
    { label: '<8°', colour: '#5b7eb5' },
    { label: '8–14°', colour: '#79a8d4' },
    { label: '14–18°', colour: '#74c6c4' },
    { label: '18–23°', colour: '#5cc68a' },
    { label: '23–28°', colour: '#f7c948' },
    { label: '28°+', colour: '#e87952' },
  ],
  evening: [
    { label: '<6°', colour: '#5472a8' },
    { label: '6–11°', colour: '#79a8d4' },
    { label: '11–15°', colour: '#74c6c4' },
    { label: '15–19°', colour: '#5cc68a' },
    { label: '19–24°', colour: '#f7c948' },
    { label: '24°+', colour: '#e87952' },
  ],
  rain: [
    { label: 'Dry', colour: '#f0eee8' },
    { label: '0.2–0.5', colour: '#c8e0f0' },
    { label: '0.5–1.5', colour: '#8bbbe2' },
    { label: '1.5–3', colour: '#5592d4' },
    { label: '3–6', colour: '#3968b8' },
    { label: '6+ mm', colour: '#2b408a' },
  ],
  wind: [
    { label: '<8', colour: '#efe9d6' },
    { label: '8–14', colour: '#bfe0c8' },
    { label: '14–20', colour: '#7dc7a8' },
    { label: '20–26', colour: '#48a4a6' },
    { label: '26–34', colour: '#4b79b8' },
    { label: '34+ km/h', colour: '#694e9a' },
  ],
  humidity: [
    { label: '<8°', colour: '#e8efe8' },
    { label: '8–13°', colour: '#b5dec6' },
    { label: '13–17°', colour: '#6dc598' },
    { label: '17–20°', colour: '#e5cc68' },
    { label: '20–23°', colour: '#e89056' },
    { label: '23°+', colour: '#c95252' },
  ],
};

export function renderMapLegend(
  layer: MapLayer,
  filter: BandFilter,
  onSelectFilter: (filter: BandFilter) => void,
  onHoverBand: (band: number | null) => void,
  caption?: string,
): HTMLElement {
  const box = el('div', 'map-legend');
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', 'Map key');

  const row = el('div', 'map-legend-row');
  const stops: readonly LegendStop[] = layer === 'nice'
    ? BANDS.map((band, i) => ({ label: band.name, colour: colourOnLand(bands[i].colour) }))
    : NON_NICE_STOPS[layer];

  if (layer !== 'nice') {
    const meta = LAYER_OPTIONS.find(o => o.id === layer);
    if (meta) row.append(el('span', 'legend-layer-title', meta.label));
  }

  const chips: HTMLButtonElement[] = [];
  const clickMode: 'min' | 'only' = layer === 'nice' ? 'min' : 'only';

  stops.forEach((stop, index) => {
    const active = filter !== null && filter.band === index;
    const dimmed = filter !== null && (filter.mode === 'min' ? index < filter.band : index !== filter.band);
    const cls = `legend-chip${active ? ' active' : ''}${dimmed ? ' dimmed' : ''}`;
    const chip = button(cls, swatch(stop.colour, 'legend-swatch'), () => {
      onHoverBand(null);
      onSelectFilter(active ? null : { mode: clickMode, band: index });
    }, layer === 'nice' ? `Highlight ${stop.label}, click to filter to ${stop.label} and better` : `Highlight ${stop.label}, click to lock`);
    chip.append(el('span', 'legend-name', stop.label));
    chip.setAttribute('aria-pressed', String(active));
    chip.addEventListener('pointerenter', () => {
      row.classList.add('has-hover');
      chips.forEach((c, i) => c.classList.toggle('hovered', i === index));
      onHoverBand(index);
    });
    chips.push(chip);
    row.append(chip);
  });

  row.addEventListener('pointerleave', () => {
    row.classList.remove('has-hover');
    chips.forEach(c => c.classList.remove('hovered'));
    onHoverBand(null);
  });

  if (filter !== null) {
    row.append(button('legend-reset', 'Show all', () => {
      onHoverBand(null);
      onSelectFilter(null);
    }));
  }

  box.append(row);
  if (caption) box.append(el('span', 'map-legend-caption', caption));
  return box;
}
