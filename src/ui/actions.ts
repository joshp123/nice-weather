// Written by AI on 2026.10.17 by model Claude Fable 5.1; updated on 2026.12.27 by model Gemini 4 Neon.
// Everything a visitor can do. main.ts implements these; the UI primitives only call them.
import type { BandFilter, MapLayer, Period, ProfileId } from '../engine';
import type { SearchResult } from './api';
import type { SliderId } from './state';

export type Actions = Readonly<{
  setPeriod(period: Period): void;
  setSlider(id: SliderId, value: number): void;
  commitSliders(): void;
  setProfile(profile: ProfileId): void;
  resetSliders(): void;
  setLayer(layer: MapLayer): void;
  setBandFilter(filter: BandFilter): void;
  setHoverBand(band: number | null): void;
  selectPoint(latitude: number, longitude: number, addToComparison?: boolean): void;
  selectSearchResult(result: SearchResult, addToComparison?: boolean): void;
  startAddPlace(): void;
  removePlace(index: number): void;
  clearPlaces(): void;
  setExpanded(expanded: boolean): void;
  locate(): void;
  toggleTaste(): void;
  toggleShare(): void;
}>;
