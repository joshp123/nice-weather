// Written by AI on 2026.10.17 by model Claude Fable 5.1; updated on 2026.12.27 by model Gemini 4 Neon.
// General / Cycling / Custom profiles and six sliders in real units with live curves.
import { SLIDERS, profileOfSliders, tasteFromSliders, type ProfileId } from '../engine';
import { createScoreCurve, type ScoreAxis } from './scoreCurve';
import type { Actions } from './actions';
import { button, closeIcon, el } from './dom';
import type { SliderId, SliderValues } from './state';

type Copy = Readonly<{ name: string; readout: (value: number) => string }>;

const degrees = (value: number) => `${value}°C`;

const COPY: Record<SliderId, Copy> = {
  perfectFrom: { name: 'Warm enough in sun', readout: value => degrees(value) },
  tooHotFrom: { name: 'Too hot in shade', readout: value => degrees(value) },
  walkHome: { name: 'Walk home at 21:00', readout: value => degrees(value) },
  rain: { name: 'Rain (halves score)', readout: value => `${value} mm` },
  wind: { name: 'Wind (halves score)', readout: value => `${value} km/h` },
  humidity: { name: 'Dew point (halves score)', readout: value => degrees(value) },
};

export type TastePanel = Readonly<{
  element: HTMLElement;
  update(values: SliderValues): void;
  showProgress(progress: number | null | undefined): void;
}>;

export function createTastePanel(values: SliderValues, actions: Actions): TastePanel {
  const inputs = new Map<SliderId, { input: HTMLInputElement; readout: HTMLElement; chart: ReturnType<typeof createScoreCurve> }>();
  const axisBySlider: Record<SliderId, ScoreAxis> = { perfectFrom: 'warmth', tooHotFrom: 'heat', walkHome: 'evening', rain: 'rain', wind: 'wind', humidity: 'humidity' };
  let currentValues = values;

  const close = button('icon-button', '', actions.toggleTaste, 'Close');
  close.innerHTML = closeIcon;

  const profileButtons = new Map<ProfileId, HTMLButtonElement>();
  const profiles = el('div', 'segmented profile-tabs');
  for (const [id, label] of [['general', 'General'], ['cycling', 'Cycling'], ['custom', 'Custom']] as const) {
    const btn = button('', label, () => { if (id !== 'custom') actions.setProfile(id); });
    if (id === 'custom') btn.disabled = true;
    profileButtons.set(id, btn);
    profiles.append(btn);
  }
  const syncProfiles = (next: SliderValues) => {
    const active = profileOfSliders(next);
    for (const [id, btn] of profileButtons) btn.classList.toggle('selected', id === active);
  };
  syncProfiles(values);

  const list = el('div', 'sliders');
  for (const slider of SLIDERS) {
    const copy = COPY[slider.id];
    const chart = createScoreCurve(axisBySlider[slider.id], tasteFromSliders(values), true);
    const readout = el('output', 'slider-readout', copy.readout(values[slider.id]));
    const input = el('input', 'slider-input');
    input.type = 'range';
    input.min = String(slider.min);
    input.max = String(slider.max);
    input.step = String(slider.step);
    input.value = String(values[slider.id]);
    input.id = `slider-${slider.id}`;
    input.setAttribute('aria-label', `${copy.name}, ${slider.unit}`);
    input.oninput = () => {
      const val = Number(input.value);
      readout.textContent = copy.readout(val);
      currentValues = { ...currentValues, [slider.id]: val };
      syncProfiles(currentValues);
      const taste = tasteFromSliders(currentValues);
      for (const entry of inputs.values()) entry.chart.update(taste);
      actions.setSlider(slider.id, val);
    };
    input.onchange = actions.commitSliders;
    const label = el('label', 'slider-name', copy.name);
    label.htmlFor = input.id;
    list.append(el('div', 'slider', el('div', 'slider-head', label, readout), input, chart.element));
    inputs.set(slider.id, { input, readout, chart });
  }

  const reset = button('text-button', 'Reset to General', actions.resetSliders);
  const progressText = el('span', '', '');
  const progressBar = el('span', 'progress-bar');
  const progress = el('p', 'taste-progress', progressText, el('span', 'progress-track', progressBar));
  progress.setAttribute('role', 'status');
  progress.hidden = true;

  const element = el('section', 'taste panel',
    el('header', 'panel-header', el('div', '', el('h2', 'panel-title', 'Your taste')), close),
    profiles,
    progress,
    list,
    el('div', 'taste-foot', reset));

  return {
    element,
    showProgress(fraction) {
      progress.hidden = fraction === undefined;
      progressText.textContent = fraction === null || fraction === undefined
        ? 'Loading weather for your taste…'
        : `Loading weather for your taste: ${Math.round(fraction * 100)}%`;
      progressBar.style.width = `${Math.round((fraction ?? 0) * 100)}%`;
    },
    update(next) {
      currentValues = next;
      syncProfiles(next);
      const taste = tasteFromSliders(next);
      for (const slider of SLIDERS) {
        const entry = inputs.get(slider.id)!;
        if (Number(entry.input.value) !== next[slider.id]) entry.input.value = String(next[slider.id]);
        entry.readout.textContent = COPY[slider.id].readout(next[slider.id]);
        entry.chart.update(taste);
      }
    },
  };
}
