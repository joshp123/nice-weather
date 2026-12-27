// Written by AI on 2026.10.17 by model Claude Fable 5.1; updated on 2026.12.27 by model Gemini 4 Neon.
// Find a place by name or device location, and support adding a place to an active comparison.
import type { Actions } from './actions';
import { searchPlaces } from './api';
import { button, closeIcon, el, locateIcon, searchIcon } from './dom';

export type SearchControls = Readonly<{
  field: HTMLElement;
  openButton: HTMLButtonElement;
  locateButton: HTMLButtonElement;
  focusForCompare(): void;
}>;

export function createSearch(actions: Actions): SearchControls {
  const app = () => document.getElementById('app');
  const input = el('input', 'search-input');
  input.type = 'search';
  input.placeholder = 'Search a place…';
  input.autocomplete = 'off';
  input.setAttribute('aria-label', 'Search a place');
  const results = el('ul', 'search-results panel');

  let latest = 0;
  let timer: number | undefined;
  let enterPending = false;
  let addMode = false;

  const setAddMode = (active: boolean) => {
    addMode = active;
    field.classList.toggle('compare-mode', active);
    input.placeholder = active ? 'Add a place to compare…' : 'Search a place…';
  };

  const clear = () => results.replaceChildren();
  const close = () => {
    latest++;
    enterPending = false;
    window.clearTimeout(timer);
    clear();
    setAddMode(false);
    input.blur();
    app()?.classList.remove('search-open');
  };

  input.oninput = () => {
    latest++;
    window.clearTimeout(timer);
    const query = input.value.trim();
    enterPending = false;
    if (query.length < 2) { clear(); return; }
    timer = window.setTimeout(async () => {
      const request = ++latest;
      const found = await searchPlaces(query).catch(() => []);
      if (request !== latest) return;
      results.replaceChildren(...found.slice(0, 7).map(result => {
        const pick = button('search-result', '', () => {
          const adding = addMode;
          input.value = adding ? '' : result.name;
          close();
          actions.selectSearchResult(result, adding);
        });
        pick.append(el('span', '', result.name), el('span', 'muted', result.region));
        return el('li', '', pick);
      }));
      if (enterPending) { enterPending = false; results.querySelector('button')?.click(); }
    }, 120);
  };

  input.onkeydown = event => {
    if (event.key === 'Enter') {
      const first = results.querySelector('button');
      if (first) first.click();
      else enterPending = input.value.trim().length >= 2;
    }
    if (event.key === 'Escape') close();
  };
  input.onblur = () => window.setTimeout(() => { clear(); if (!input.value.trim()) setAddMode(false); }, 160);

  const icon = el('span', 'search-icon');
  icon.innerHTML = searchIcon;
  const closeButton = button('icon-button search-close', '', close, 'Close search');
  closeButton.innerHTML = closeIcon;

  const locateButton = button('icon-button locate-button', '', () => { close(); actions.locate(); }, 'My location');
  locateButton.innerHTML = locateIcon;
  locateButton.title = 'My location. Your position finds the place name; it is not stored.';

  const field = el('div', 'search', icon, input, locateButton, closeButton, results);

  const openButton = button('icon-button search-open-button', '', () => {
    app()?.classList.add('search-open');
    input.focus();
  }, 'Search a place');
  openButton.innerHTML = searchIcon;

  return {
    field,
    openButton,
    locateButton,
    focusForCompare() {
      app()?.classList.add('search-open');
      setAddMode(true);
      input.value = '';
      input.focus();
    },
  };
}
