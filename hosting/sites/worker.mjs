// Written by AI on 2026.10.16 by model claude opus 5.5.
// The Sites Worker. It serves the app and the weather files, and does the work
// for a clicked place so the browser only draws:
//   GET /data/...                 weather files from Sites storage (R2 binding WEATHER)
//   GET /api/place?lat=&lon=      the place's name and its typical year, as JSON
//   GET /api/search?q=            places by name
//   PUT /__publish/<key>          the publisher uploads files (bearer token)
//   POST /__prune                 the publisher removes forecast runs no longer current or previous

import {bandOf as bandWord} from './score-bands.mjs';
import {releaseStorage} from './release-storage.mjs';
import { createFinePlaceLoader, placeNumbers, placeMonths, encodeFinePlacePacket, mapPointWeights, blendPlaceNumbers } from './fine-place.mjs';
import { fineMethodHtml } from './fine-credits.mjs';
import { placeCardSummary } from './place-presentation.mjs';
import { shareImagePng, decodeScorePng, previewMap, sharePlaceTitle } from './share-template.mjs';
import { shareImage } from './share-image.mjs';
import { createNamedPlaceLoader, namedPlaceNumbers, namedPlaceMonths } from './named-place.mjs';
import {createFineMapLoader} from './fine-map.mjs';

const WEB_ASSETS = /*WEB_ASSETS*/ {};
const IMMUTABLE = 'public, max-age=31536000, immutable';

async function refreshSignature(secret, expires) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`forecast:${expires}`)))));
}

async function isForecastPublisher(request, env) {
  const token = request.headers.get('Authorization')?.replace(/^Bearer /, '') ?? '';
  const [scope, expires, signature] = token.split('.');
  return scope === 'forecast' && Number(expires) > Date.now() && Number(expires) <= Date.now() + 3600000
    && signature === await refreshSignature(env.WEATHER_PUBLISH_TOKEN, expires);
}

async function siteTool(request, env) {
  const { id, method, params } = await request.json();
  const reply = (result) => Response.json({ jsonrpc: '2.0', id, result });
  if (method === 'server/discover') return reply({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } });
  if (method === 'initialize') return reply({ protocolVersion: '2026-07-28', capabilities: { tools: {} }, serverInfo: { name: 'Nice Weather', version: '1' } });
  if (method === 'tools/list') return reply({ tools: [{ name: 'begin_forecast_refresh', description: 'Start the owner’s daily ECMWF forecast refresh. Returns a temporary upload credential and the standalone program URL. Follow the saved instructions; keep credentials out of output.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] });
  if (method === 'tools/call' && params?.name === 'begin_forecast_refresh') {
    if (!env.WEATHER_OWNER_EMAIL || request.headers.get('oai-authenticated-user-email') !== env.WEATHER_OWNER_EMAIL) return reply({ isError: true, content: [{ type: 'text', text: 'Only the Site owner can refresh the forecast.' }] });
    const expires = String(Date.now() + 3600000);
    const origin = new URL(request.url).origin;
    return reply({ content: [{ type: 'text', text: JSON.stringify({ token: `forecast.${expires}.${await refreshSignature(env.WEATHER_PUBLISH_TOKEN, expires)}`, expiresAt: new Date(Number(expires)).toISOString(), binary: `${origin}/data/runner/niceweather-linux-amd64`, instructions: `${origin}/data/runner/refresh.md`, site: origin }) }] });
  }
  return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
}

// ---------------------------------------------------------------- storage helpers

const memo = new Map();
let fineLoaders = new WeakMap();
const namedLoaders = new WeakMap();
let fineMapLoaders = new WeakMap();
function fineMaps(bucket) {
  if (!fineMapLoaders.has(bucket)) fineMapLoaders.set(bucket, createFineMapLoader(async key => {
    const object = await bucket.get(key);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  }));
  return fineMapLoaders.get(bucket);
}
function namedPlaces(bucket) {
  if (!namedLoaders.has(bucket)) namedLoaders.set(bucket, createNamedPlaceLoader(async key => {
    const object = await bucket.get(key);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  }));
  return namedLoaders.get(bucket);
}
function finePlaces(bucket) {
  if (!fineLoaders.has(bucket)) fineLoaders.set(bucket, createFinePlaceLoader(async key => {
    if (key === 'v6/fine/current.json') {
      const configuration = await fineMaps(bucket).configuration();
      if (configuration?.fine) return new TextEncoder().encode(JSON.stringify(configuration.fine));
    }
    const object = await bucket.get(key);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  }));
  return fineLoaders.get(bucket);
}
async function cachedJson(bucket, key, seconds) {
  const hit = memo.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const object = await bucket.get(key);
  const value = object ? await object.json() : null;
  memo.set(key, { value, expires: Date.now() + seconds * 1000 });
  return value;
}

async function readBytes(bucket, key, offset, length) {
  const object = await bucket.get(key, { range: { offset, length } });
  return object ? new DataView(await object.arrayBuffer()) : null;
}

// ---------------------------------------------------------------- places

let placesPromise;
function loadPlaces(bucket) {
  placesPromise ??= (async () => {
    const text = await (await bucket.get('places.tsv')).text();
    const places = text.split('\n').map((line) => {
      const [name, plainName, region, latitude, longitude, population, geonamesPlainName = plainName, searchAliases = ''] = line.split('\t');
      const keys = [...new Set([plainName, geonamesPlainName, ...searchAliases.split('|')].filter(Boolean).map(normalise))];
      return { name, plainName, keys, slug: slugFor(plainName, region), region, latitude: Number(latitude), longitude: Number(longitude), population: Number(population) };
    });
    const bySlug = new Map();
    for (const place of [...places].sort((left, right) => right.population - left.population)) {
      if (!bySlug.has(place.slug)) bySlug.set(place.slug, place);
    }
    const byFirstLetters = new Map();
    for (const place of places) {
      for (const firstLetters of new Set(place.keys.map(key => key.slice(0, 2)))) {
        if (!byFirstLetters.has(firstLetters)) byFirstLetters.set(firstLetters, []);
        byFirstLetters.get(firstLetters).push(place);
      }
    }
    const byDegree = new Map();
    for (const place of places) {
      const key = `${Math.floor(place.latitude)},${Math.floor(place.longitude)}`;
      if (!byDegree.has(key)) byDegree.set(key, []);
      byDegree.get(key).push(place);
    }
    return { places, byDegree, bySlug, byFirstLetters };
  })();
  return placesPromise;
}

const normalise = (text) => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const kebab = (text) => normalise(text).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const countryOf = (region) => kebab(region.split(',').pop() ?? '');
/** "Chania" in "Crete, Greece" -> "greece/chania": the country, then the place, as a readable URL path. */
const slugFor = (plainName, region) => `${countryOf(region)}/${kebab(plainName)}`;

function kilometres(latitudeA, longitudeA, latitudeB, longitudeB) {
  const radians = Math.PI / 180;
  const x = (longitudeB - longitudeA) * radians * Math.cos(((latitudeA + latitudeB) / 2) * radians);
  const y = (latitudeB - latitudeA) * radians;
  return Math.sqrt(x * x + y * y) * 6371;
}

/** The town or city you clicked in, as a map app would name it: size counts, but falls off fast with distance,
 *  so a click in Manila names Manila, not one of its districts or Quezon City next door. */
async function nameForPoint(bucket, latitude, longitude) {
  const { byDegree, bySlug } = await loadPlaces(bucket);
  let best = null;
  let bestPull = 0;
  let exact = null;
  let nearest = null;
  let nearestDistance = Infinity;
  for (let dLatitude = -1; dLatitude <= 1; dLatitude++) {
    for (let dLongitude = -1; dLongitude <= 1; dLongitude++) {
      for (const place of byDegree.get(`${Math.floor(latitude) + dLatitude},${Math.floor(longitude) + dLongitude}`) ?? []) {
        const distance = kilometres(latitude, longitude, place.latitude, place.longitude);
        if (distance === 0 && (!exact || place.population > exact.population)) exact = place;
        const pull = place.population / (distance + 2) ** 2;
        if (distance < 30 && pull > bestPull) { best = place; bestPull = pull; }
        if (distance < nearestDistance) { nearest = place; nearestDistance = distance; }
      }
    }
  }
  best = exact ?? best;
  if (best) return { name: best.name, plainName: best.plainName, region: best.region, latitude: best.latitude, longitude: best.longitude, slug: bySlug.get(best.slug) === best ? best.slug : undefined };
  if (nearest) return { name: `Near ${nearest.name}`, plainName: `Near ${nearest.plainName}`, region: nearest.region };
  const north = latitude >= 0 ? 'N' : 'S';
  const east = longitude >= 0 ? 'E' : 'W';
  return { name: `${Math.abs(latitude).toFixed(2)}° ${north}, ${Math.abs(longitude).toFixed(2)}° ${east}`, region: '' };
}

async function placeForPoint(bucket, latitude, longitude) {
  const named = await nameForPoint(bucket, latitude, longitude);
  if (await fineMaps(bucket).configuration()) {
    const exact = named.latitude !== undefined && Math.abs(latitude - named.latitude) < 1e-7 && Math.abs(longitude - named.longitude) < 1e-7;
    return exact ? {...named, latitude, longitude} : {name: named.name.startsWith('Near ') ? named.name : `Near ${named.name}`, region: named.region, latitude, longitude};
  }
  return { latitude, longitude, ...named };
}

// Islands and regions people search for, which the town list does not name, with the towns that stand for them.
const AREA_TOWNS = {
  tenerife: ['spain/adeje', 'spain/arona', 'spain/santa-cruz-de-tenerife'], 'gran canaria': ['spain/las-palmas-de-gran-canaria'], lanzarote: ['spain/arrecife'],
  fuerteventura: ['spain/puerto-del-rosario'], 'canary islands': ['spain/arona', 'spain/las-palmas-de-gran-canaria'], canaries: ['spain/arona', 'spain/las-palmas-de-gran-canaria'],
  mallorca: ['spain/palma'], majorca: ['spain/palma'], ibiza: ['spain/ibiza'], madeira: ['portugal/funchal'], algarve: ['portugal/faro', 'portugal/albufeira'],
  'costa del sol': ['spain/malaga', 'spain/marbella'], crete: ['greece/chania', 'greece/heraklion'], santorini: ['greece/fira'], corfu: ['greece/kerkyra'],
  corsica: ['france/ajaccio'], sardinia: ['italy/cagliari'], sicily: ['italy/palermo', 'italy/catania'], cyprus: ['cyprus/limassol', 'cyprus/paphos'],
  malta: ['malta/birkirkara', 'malta/valletta'], provence: ['france/marseille', 'france/aix-en-provence'], tuscany: ['italy/florence'], amalfi: ['italy/amalfi'],
  bali: ['indonesia/denpasar'], phuket: ['thailand/phuket'], maui: ['united-states/kahului'], oahu: ['united-states/honolulu'], hawaii: ['united-states/honolulu'],
};

const COORDINATES = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;
const asResult = ({ name, region, latitude, longitude, slug }) => ({ name, region, latitude, longitude, slug });

function editDistanceAtMost(left, right, limit) {
  if (Math.abs(left.length - right.length) > limit) return false;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
    if (Math.min(...current) > limit) return false;
    previous = current;
  }
  return previous[right.length] <= limit;
}

async function search(bucket, query) {
  const { places, bySlug, byFirstLetters } = await loadPlaces(bucket);
  const coordinates = query.match(COORDINATES);
  if (coordinates) {
    const latitude = Number(coordinates[1]);
    const longitude = Number(coordinates[2]);
    if (Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) return [await placeForPoint(bucket, latitude, longitude)];
  }
  const wanted = normalise(query.trim()).replace(/\s+/g, ' ');
  if (wanted.length < 2) return [];
  const exact = (place) => (place.keys.includes(wanted) ? 0 : 1);
  const byBiggest = (left, right) => exact(left) - exact(right) || right.population - left.population;
  const areaTowns = (AREA_TOWNS[wanted] ?? []).map((slug) => bySlug.get(slug)).filter(Boolean);
  let found = places.filter((place) => place.keys.some(key => key.startsWith(wanted)));
  // "Málaga Spain", "san diego, california": a name, then its region or country.
  if (!found.length && /[ ,]/.test(wanted)) {
    const words = wanted.split(/[ ,]+/).filter(Boolean);
    for (let split = words.length - 1; split >= 1 && !found.length; split--) {
      const name = words.slice(0, split).join(' ');
      const where = words.slice(split).join(' ');
      found = places.filter((place) => place.keys.some(key => key.startsWith(name)) && normalise(place.region).includes(where));
    }
  }
  // Another spelling of the same name ("Marrakech" for Marrakesh): close names with the same first letters.
  if (found.length < 3 && wanted.length >= 4) {
    const close = (byFirstLetters.get(wanted.slice(0, 2)) ?? []).filter((place) => !found.includes(place) && place.keys.some(key => editDistanceAtMost(key.slice(0, wanted.length + 1), wanted, 2)));
    found = [...found, ...close.sort(byBiggest).slice(0, 5)];
  }
  found.sort(byBiggest);
  // One result per name and region (GeoNames lists two villages called Lisbon in Ohio); a link only where the slug names this place.
  const shown = new Set();
  return [...areaTowns, ...found.filter((place) => !areaTowns.includes(place))]
    .filter((place) => !shown.has(`${place.name}|${place.region}`) && shown.add(`${place.name}|${place.region}`))
    .slice(0, 8).map((place) => ({ ...asResult(place), slug: bySlug.get(place.slug) === place ? place.slug : undefined }));
}

// ---------------------------------------------------------------- a place's typical year

// v6/climate/facts.bin: the 0.25° grid (1440 x 721, north to south, from 180°W), 72 bytes a point:
// twelve months x [air high, feels-like at 21:00, dew point (°C = byte / 3 - 30), wet days %, sunny %, wind km/h x 2].
// Sea points are all zeros. See .agent/v6-contract.md.
const FACTS_KEY = 'v6/climate/facts.bin';
const FINE_WIDTH = 1440;
const FINE_HEIGHT = 721;
const FACT_BYTES_PER_POINT = 72;
const temperatureFromByte = (byte) => Math.round((byte / 3 - 30) * 10) / 10;

function decodeTypicalYear(view, offset) {
  return Array.from({ length: 12 }, (_, month) => {
    const at = offset + month * 6;
    return {
      month: month + 1,
      highC: temperatureFromByte(view.getUint8(at)),
      feelsAt21C: temperatureFromByte(view.getUint8(at + 1)),
      dewPointC: temperatureFromByte(view.getUint8(at + 2)),
      wetDaysPercent: view.getUint8(at + 3),
      sunnyPercent: view.getUint8(at + 4),
      windKmh: view.getUint8(at + 5) / 2,
    };
  });
}

/** The same exact-coordinate, row-major nearest land point used by the browser. */
async function nearestLandPoint(bucket, latitude, longitude) {
  const offsets = await Promise.all(Array.from({ length: 12 }, (_, month) => monthlyOffsets(bucket, month + 1)));
  const index = nearestFineIndex(latitude, longitude, offsets);
  if (index === null) return null;
  const view = await readBytes(bucket, FACTS_KEY, index * FACT_BYTES_PER_POINT, FACT_BYTES_PER_POINT);
  if (!view) return null;
  return { row: Math.floor(index / FINE_WIDTH), column: index % FINE_WIDTH, months: decodeTypicalYear(view, 0) };
}

/** A place's typical year with the default taste's score for each month (null where unknown), or null at sea. */
async function typicalYearForPlace(bucket, latitude, longitude) {
  if (await fineMaps(bucket).configuration()) {
    const packet = await finePlaces(bucket).load(latitude, longitude);
    if (packet) return Promise.all(placeMonths(packet).map(async month => {
      const numbers = await fineMaps(bucket).numbers(latitude, longitude, {kind: 'month', month: month.month});
      return numbers ? {...month, score: numbers.score, niceDayShare: numbers.niceDayShare} : month;
    }));
  }
  const named = await namedPlaces(bucket).load(latitude, longitude);
  if (named) return namedPlaceMonths(named);
  const fine = finePlaces(bucket);
  if (await fine.enabled()) {
    const packet = await fine.load(latitude, longitude);
    return packet ? placeMonths(packet) : null;
  }
  return overviewYearForPlace(bucket, latitude, longitude);
}

async function overviewYearForPlace(bucket, latitude, longitude) {
  const point = await nearestLandPoint(bucket, latitude, longitude);
  if (!point) return null;
  const samples = await Promise.all(mapPointWeights(latitude, longitude, () => true).map(async sample => ({
    weight: sample.weight, scores: await readBytes(bucket, 'v6/climate/scores.bin', sample.index * 12, 12),
  })));
  return point.months.map((month, index) => {
    const valid = samples.filter(sample => sample.scores && sample.scores.getUint8(index) !== 255);
    const weight = valid.reduce((sum, sample) => sum + sample.weight, 0);
    return { ...month, score: weight ? valid.reduce((sum, sample) => sum + sample.scores.getUint8(index) * sample.weight, 0) / weight : null };
  });
}

// ---------------------------------------------------------------- shareable URLs

// App paths: /, /<period>, /<slug>, /<slug>/<period>, /@<lat>,<lon>[,<zoom>z][/<period>].
const MONTH_WORDS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_ABBREVIATIONS = MONTH_WORDS.map(word => word.slice(0, 3));

function periodFromWord(word) {
  if (word === 'next-14-days') return { word, kind: 'forecast', when: 'over the next 14 days' };
  if (/^\d{4}-\d{2}-\d{2}$/.test(word) && !Number.isNaN(Date.parse(`${word}T12:00:00Z`))) return { word, kind: 'forecast', date: word, when: `on ${new Date(`${word}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}` };
  const dateRange = /^(\d{4}-\d{2}-\d{2})-to-(\d{4}-\d{2}-\d{2})$/.exec(word);
  if (dateRange && !Number.isNaN(Date.parse(`${dateRange[1]}T12:00:00Z`)) && !Number.isNaN(Date.parse(`${dateRange[2]}T12:00:00Z`))) {
    const fmt = d => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
    return { word, kind: 'forecast', firstDate: dateRange[1], lastDate: dateRange[2], when: `from ${fmt(dateRange[1])} to ${fmt(dateRange[2])}` };
  }
  const month = MONTH_WORDS.indexOf(word);
  if (month >= 0) return { word, kind: 'climate', months: [month + 1], when: `in ${word[0].toUpperCase()}${word.slice(1)}` };
  const run = word.split('-');
  if (run.length === 2 && run.every(part => MONTH_ABBREVIATIONS.includes(part))) {
    const start = MONTH_ABBREVIATIONS.indexOf(run[0]), end = MONTH_ABBREVIATIONS.indexOf(run[1]);
    const months = Array.from({ length: (end - start + 12) % 12 + 1 }, (_, index) => (start + index) % 12 + 1);
    const capitalised = index => MONTH_WORDS[index][0].toUpperCase() + MONTH_WORDS[index].slice(1);
    return { word, kind: 'climate', months, when: `from ${capitalised(start)} to ${capitalised(end)}` };
  }
  if (word === 'year') return { word, kind: 'climate', months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], when: 'all year' };
  return null;
}

async function datedPeriod(bucket, period) {
  if (period?.firstDate && period?.lastDate) {
    const forecast = await cachedJson(bucket, 'v6/forecast/current.json', 0);
    if (!forecast) return null;
    const firstDay = Math.round((Date.parse(`${period.firstDate}T12:00:00Z`) - Date.parse(`${forecast.firstDate}T12:00:00Z`)) / 86400000);
    const lastDay = Math.round((Date.parse(`${period.lastDate}T12:00:00Z`) - Date.parse(`${forecast.firstDate}T12:00:00Z`)) / 86400000);
    return firstDay >= 0 && lastDay < forecast.days && firstDay <= lastDay ? { ...period, firstDay, lastDay } : { word: 'next-14-days', kind: 'forecast', when: 'over the next 14 days' };
  }
  if (!period?.date) return period;
  const forecast = await cachedJson(bucket, 'v6/forecast/current.json', 0);
  if (!forecast) return null;
  const day = Math.round((Date.parse(`${period.date}T12:00:00Z`) - Date.parse(`${forecast.firstDate}T12:00:00Z`)) / 86400000);
  return day >= 0 && day < forecast.days ? { ...period, day } : null;
}

/** A place and period, or null for an unknown path. */
async function viewFromPath(bucket, pathname) {
  const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.length > 3) return null;
  if (!parts.length) return { place: null, period: null };
  if (parts[0].startsWith('@')) {
    const [latitude, longitude] = parts[0].slice(1).split(',').map(Number);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || parts.length > 2) return null;
    const period = parts[1] ? await datedPeriod(bucket, periodFromWord(parts[1])) : null;
    if (parts[1] && !period) return null;
    return { place: await placeForPoint(bucket, latitude, longitude), period };
  }
  if (parts.length === 1 && periodFromWord(parts[0])) {
    const period = await datedPeriod(bucket, periodFromWord(parts[0]));
    return period ? { place: null, period } : null;
  }
  const { bySlug } = await loadPlaces(bucket);
  const place = parts.length >= 2 ? bySlug.get(`${parts[0]}/${parts[1]}`) : null;
  if (!place) return null;
  const period = parts[2] ? await datedPeriod(bucket, periodFromWord(parts[2])) : null;
  if (parts[2] && !period) return null;
  return { place, period };
}

// The twelve monthly bytes cannot describe a run's distribution. Read the same
// sampled days and fine offsets as the app for a place's default-taste preview.
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const wrap = (value, width) => (value % width + width) % width;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const weatherFiles = new Map();
function weatherFile(bucket, key, decode) {
  if (!weatherFiles.has(key)) {
    weatherFiles.set(key, (async () => {
      const object = await bucket.get(key);
      if (!object) throw new Error(`Weather file missing: ${key}`);
      return decode(new Uint8Array(await object.arrayBuffer()));
    })().catch(error => { weatherFiles.delete(key); throw error; }));
  }
  return weatherFiles.get(key);
}

async function decodeGreyscalePng(png) {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = view.getUint32(16), height = view.getUint32(20);
  if (width !== FINE_WIDTH || height !== FINE_HEIGHT || png[24] !== 8 || png[25] !== 0 || png[28] !== 0) throw new Error('Expected a fine-grid greyscale PNG');
  const chunks = [];
  for (let at = 8; at < png.length;) {
    const length = view.getUint32(at);
    if (String.fromCharCode(...png.subarray(at + 4, at + 8)) === 'IDAT') chunks.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const filtered = new Uint8Array(await new Response(new Blob(chunks).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const values = new Uint8Array(width * height);
  for (let row = 0; row < height; row++) {
    const filter = filtered[row * (width + 1)], source = row * (width + 1) + 1, target = row * width;
    for (let column = 0; column < width; column++) {
      const left = column ? values[target + column - 1] : 0, up = row ? values[target - width + column] : 0, diagonal = row && column ? values[target - width + column - 1] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - diagonal;
        const a = Math.abs(estimate - left), b = Math.abs(estimate - up), c = Math.abs(estimate - diagonal);
        predictor = a <= b && a <= c ? left : b <= c ? up : diagonal;
      }
      values[target + column] = (filtered[source + column] + predictor) & 255;
    }
  }
  return values;
}
const monthlyOffsets = (bucket, month) => weatherFile(bucket, `v6/climate/offsets-${String(month).padStart(2, '0')}.png`, decodeGreyscalePng);

function decodeCellOrdinals(bytes) {
  const pairs = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  const land = new Int32Array(360 * 180).fill(-1);
  for (let cell = 0; cell < pairs.length / 2; cell++) land[pairs[cell * 2] * 360 + pairs[cell * 2 + 1]] = cell;
  const rowNearest = new Int32Array(land.length).fill(-1), rowDistance = new Float64Array(land.length).fill(Infinity);
  for (let row = 0; row < 180; row++) {
    let nearest = -1080;
    for (let column = -360; column < 720; column++) {
      if (land[row * 360 + wrap(column, 360)] >= 0) nearest = column;
      if (column >= 0 && column < 360 && nearest !== -1080) {
        rowNearest[row * 360 + column] = land[row * 360 + wrap(nearest, 360)];
        rowDistance[row * 360 + column] = (column - nearest) ** 2;
      }
    }
    nearest = 1080;
    for (let column = 719; column >= -360; column--) {
      if (land[row * 360 + wrap(column, 360)] >= 0) nearest = column;
      if (column >= 0 && column < 360 && nearest !== 1080 && (column - nearest) ** 2 < rowDistance[row * 360 + column]) {
        rowNearest[row * 360 + column] = land[row * 360 + wrap(nearest, 360)];
        rowDistance[row * 360 + column] = (column - nearest) ** 2;
      }
    }
  }
  const ordinals = new Uint16Array(land.length);
  for (let row = 0; row < 180; row++) for (let column = 0; column < 360; column++) {
    const index = row * 360 + column;
    if (land[index] >= 0) { ordinals[index] = land[index]; continue; }
    let distance = Infinity;
    for (let sourceRow = 0; sourceRow < 180; sourceRow++) {
      const candidate = sourceRow * 360 + column, squared = (row - sourceRow) ** 2 + rowDistance[candidate];
      if (squared < distance) { distance = squared; ordinals[index] = rowNearest[candidate]; }
    }
  }
  return ordinals;
}

function nearestFineIndex(latitude, longitude, offsets) {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -60 || latitude > 90) return null;
  const x = wrap((longitude + 180) * 4, FINE_WIDTH), y = (90 - latitude) * 4;
  const centreColumn = Math.round(x), centreRow = Math.round(y);
  let nearest = null, distance = Infinity;
  for (let dr = -2; dr <= 2; dr++) {
    const row = centreRow + dr;
    if (row < 0 || row > 600) continue;
    for (let dc = -2; dc <= 2; dc++) {
      const column = centreColumn + dc, index = row * FINE_WIDTH + wrap(column, FINE_WIDTH);
      if (offsets.some(month => month[index] === 255)) continue;
      const squared = (row - y) ** 2 + (column - x) ** 2;
      if (squared < distance) { nearest = index; distance = squared; }
    }
  }
  return nearest;
}

async function defaultPeriodJudgement(bucket, latitude, longitude, period) {
  if (period.kind === 'climate' && await fineMaps(bucket).configuration()) {
    const [packet, numbers] = await Promise.all([finePlaces(bucket).load(latitude, longitude), fineMaps(bucket).numbers(latitude, longitude, period)]);
    if (packet && numbers) return {...placeNumbers(packet, period), ...numbers};
  }
  const named = await namedPlaces(bucket).load(latitude, longitude, period);
  const namedJudgement = named && namedPlaceNumbers(named, period);
  if (namedJudgement && period.kind !== 'forecast') return namedJudgement;
  const fine = finePlaces(bucket);
  if (period.kind === 'climate' && await fine.enabled()) {
    const packet = await fine.load(latitude, longitude);
    return packet ? placeNumbers(packet, period) : null;
  }
  let groups;
  if (period.kind === 'forecast') {
    const current = await cachedJson(bucket, 'v6/forecast/current.json', 60);
    if (!current) return null;
    const days = !namedJudgement || period.day === undefined ? Array.from({length: 14}, (_, day) => day) : [period.day];
    groups = days.map(day => {
      const date = new Date(`${current.firstDate}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + day);
      return {month: date.getUTCMonth() + 1, samples: 14, firstDay: day, count: 1, days: 1, key: `v6/forecast/${current.run}/days.bin`};
    });
  } else groups = period.months.map(month => ({month, samples: 8, firstDay: 0, count: 8, days: MONTH_DAYS[month - 1], key: `v6/climate/month-${String(month).padStart(2, '0')}.bin`}));
  const [ordinals, ...offsets] = await Promise.all([weatherFile(bucket, 'v6/cells.bin', decodeCellOrdinals), ...groups.map(group => monthlyOffsets(bucket, group.month))]);
  const points = mapPointWeights(latitude, longitude, index => offsets.every(month => month[index] !== 255));
  if (!points.length) return null;
  const recordsByCell = new Map();
  const judgements = await Promise.all(points.map(async point => {
    const row = Math.floor(point.index / FINE_WIDTH), column = point.index % FINE_WIDTH;
    const cell = ordinals[clamp(Math.floor(row / 4), 0, 179) * 360 + Math.floor(column / 4)];
    const packets = await Promise.all(groups.map(async (group, groupIndex) => {
      const offset = (offsets[groupIndex][point.index] - 128) / 10;
      const address = `${group.key}/${cell}/${group.samples}`;
      if (!recordsByCell.has(address)) recordsByCell.set(address, readBytes(bucket, group.key, cell * group.samples * 15, group.samples * 15));
      const view = await recordsByCell.get(address);
      if (!view) throw new Error(`Weather records missing: ${group.key}`);
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      return Array.from({length: group.count}, (_, sample) => ({record: bytes.slice((group.firstDay + sample) * 15, (group.firstDay + sample + 1) * 15), offset, weight: group.days / group.count, forecastDay: group.firstDay + sample}));
    }));
    const days = packets.flat();
    const numbersFor = selected => placeNumbers({source: 'forecast', fineIndex: point.index, records: selected.map(day => day.record), offsetsC: selected.map(day => day.offset), weights: selected.map(day => day.weight)}, period);
    const selected = period.kind === 'forecast' && period.day !== undefined ? days.filter(day => day.forecastDay === period.day) : days;
    const dayJudgements = period.kind === 'forecast' && !namedJudgement ? days.map(day => numbersFor([day])) : undefined;
    return {numbers: numbersFor(selected), weight: point.weight, dayJudgements};
  }));
  const overview = blendPlaceNumbers(judgements);
  if (period.kind === 'forecast' && !namedJudgement) {
    overview.dayJudgements = Array.from({length: 14}, (_, day) => blendPlaceNumbers(judgements.map(point => ({numbers: point.dayJudgements[day], weight: point.weight}))));
  }
  return namedJudgement ? {...overview, ...namedJudgement, parts: overview.parts, typical: overview.typical, factsAvailable: true} : overview;
}

const escapeHtml = (text) => text.replace(/[&<>"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character]);

async function previewFor(bucket, origin, pathname, view, search = '') {
  const { place } = view;
  const period = view.period ?? { word: 'next-14-days', kind: 'forecast', when: 'over the next 14 days' };
  const placeName = place ? place.name : null;
  const query = new URLSearchParams(search);
  const sliderDefaults = {perfectFrom: 23, tooHotFrom: 28, walkHome: 19, humidity: 23, wind: 46, rain: 4};
  const customTaste = Object.entries(sliderDefaults).some(([name, value]) => query.has(name) && Number.isFinite(Number(query.get(name))) && Number(query.get(name)) !== value);
  if (customTaste) return {
    title: placeName && period ? `${placeName} ${period.when}: Nice!` : 'Nice! Where on earth is the weather nice?',
    description: placeName && period ? `Weather in ${placeName} ${period.when}, with your own taste. Open the map to see its score and nice-day counts.` : 'Find weather by your own taste. Open the map to see scores and nice-day counts.',
    image: null,
    url: `${origin}${pathname}${search}`,
  };
  let title = 'Nice! Where on earth is the weather nice?';
  let description = 'A map of the whole world coloured by how nice the weather feels, for the next 14 days or any month of a typical year. Set your own taste.';
  if (placeName && period) {
    title = `${placeName} ${period.when}: Nice!`;
    const judgement = await defaultPeriodJudgement(bucket, place.latitude, place.longitude, period);
    description = judgement === null ? `How nice the weather is in ${placeName} ${period.when}.` : `${placeName} ${period.when}: ${bandWord(judgement.score)}${judgement.totalDays > 1 ? ' most days' : ''}, nice score ${Math.floor(judgement.score)} out of 100.`;
    if (judgement && judgement.totalDays > 1) description += ` Nice or better on ${judgement.niceDayCount} of ${judgement.countedDays ?? judgement.totalDays} days, perfect on ${judgement.perfectDayCount}, awful on ${judgement.awfulDayCount}.`;
  } else if (placeName) {
    title = `${placeName}: Nice!`;
    description = `How nice the weather will be in ${placeName} over the next 14 days, and in every month of a typical year.`;
  } else if (period?.kind === 'climate') {
    title = `Where is the weather nice ${period.when}? Nice!`;
  }
  const image = `${origin}/preview/share.png?path=${encodeURIComponent(pathname)}`;
  return { title, description, image, url: `${origin}${pathname}` };
}

function withPreview(html, preview) {
  const tags = [
    `<meta name="description" content="${escapeHtml(preview.description)}" />`,
    `<link rel="canonical" href="${escapeHtml(preview.url)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Nice!" />`,
    `<meta property="og:title" content="${escapeHtml(preview.title)}" />`,
    `<meta property="og:description" content="${escapeHtml(preview.description)}" />`,
    `<meta property="og:url" content="${escapeHtml(preview.url)}" />`,
    ...(preview.image ? [
      `<meta property="og:image" content="${escapeHtml(preview.image)}" />`,
      `<meta property="og:image:width" content="1200" />`,
      `<meta property="og:image:height" content="630" />`,
    ] : []),
    `<meta name="twitter:card" content="${preview.image ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:title" content="${escapeHtml(preview.title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(preview.description)}" />`,
    ...(preview.image ? [`<meta name="twitter:image" content="${escapeHtml(preview.image)}" />`] : []),
  ].join('\n    ');
  return html
    .replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(preview.title)}</title>`)
    .replace(/<meta name="description"[^>]*>\s*/, '')
    .replace('</head>', `    ${tags}\n  </head>`);
}

// ---------------------------------------------------------------- daily outlooks

// Written by AI on 2026.10.17 by model GPT-6.1 Sol.
const OUTLOOK_REGIONS = {
  world: { name: 'World', centre: '20,0,1.5z' },
  europe: { name: 'Europe', centre: '49,15,3z' },
  usa: { name: 'USA', centre: '39,-98,3z' },
};
// The outlook page shares the method page's stylesheets (Barlow and the design tokens), so it looks like the rest of the site.
const OUTLOOK_STYLE = `
  body{margin:0;background:var(--page);color:var(--text);font:17px/1.6 var(--font);overflow:auto}
  main{max-width:1200px;margin:0 auto;padding:var(--margin) var(--margin) 64px}
  header{display:flex;align-items:center;justify-content:space-between;gap:var(--gutter);flex-wrap:wrap;margin-bottom:40px}
  a{color:inherit}
  .brand{font-family:var(--font-brand);font-weight:var(--weight-brand);letter-spacing:var(--brand-tracking);font-size:var(--wordmark-size);line-height:1;text-decoration:none}
  nav{display:grid;grid-auto-flow:column;gap:var(--space-1);height:var(--control);padding:var(--space-1);border-radius:var(--radius-control);background:var(--raised)}
  nav a{display:grid;place-items:center;padding:0 var(--space-4);border-radius:calc(var(--radius-control) - var(--space-1));color:var(--muted);text-decoration:none;font-size:var(--size-body)}
  nav a:hover{color:var(--text)}
  nav [aria-current]{background:var(--selected-background);color:var(--selected-text)}
  .eyebrow{font-size:var(--size-small);line-height:var(--line-small);color:var(--muted);margin:0 0 var(--space-2)}
  h1{font-size:clamp(24px,3vw,34px);line-height:1.25;font-weight:var(--weight-strong);max-width:960px;margin:0 0 var(--space-5)}
  .poster{display:block;width:100%;height:auto;border:var(--rule) solid var(--border);border-radius:var(--radius-panel)}
  .actions{display:flex;align-items:center;gap:var(--gap);flex-wrap:wrap;margin:var(--space-5) 0 var(--space-4)}
  .actions a,.actions button{display:inline-flex;align-items:center;height:var(--control);padding:0 var(--space-4);border:0;border-radius:var(--radius-control);background:var(--raised);color:var(--text);font:inherit;font-size:var(--size-body);text-decoration:none;cursor:pointer}
  .actions a:hover,.actions button:hover{background:var(--hover)}
  .actions button{background:var(--selected-background);color:var(--selected-text)}
  :focus-visible{outline:var(--focus-width) solid var(--text);outline-offset:var(--focus-width)}
  .note{font-size:var(--size-small);line-height:var(--line-small);color:var(--muted);max-width:720px;margin:0}
  .status{min-height:var(--line-small);margin-top:var(--space-2)}.unavailable{max-width:720px;padding:48px 0}
  @media(max-width:600px){header{margin-bottom:28px}.actions a,.actions button{flex:1;justify-content:center}}
`;

async function outlookPage(request, bucket, url, serveAsset) {
  const region = url.pathname.slice('/outlook/'.length);
  const settings = Object.hasOwn(OUTLOOK_REGIONS, region) ? OUTLOOK_REGIONS[region] : null;
  if (!settings) return new Response('Not found', { status: 404 });
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const tomorrowDate = tomorrow.toISOString().slice(0, 10);
  const requestedDate = url.searchParams.get('date') ?? tomorrowDate;
  const outlookDate = new Date(`${requestedDate}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate) || Number.isNaN(outlookDate.valueOf()) || outlookDate.toISOString().slice(0, 10) !== requestedDate) {
    return new Response('Use a date in YYYY-MM-DD format.', { status: 400 });
  }
  const forTomorrow = requestedDate === tomorrowDate;
  const current = await cachedJson(bucket, 'v6/forecast/current.json', 0);
  const runs = current ? [current.run, ...(url.searchParams.has('date') ? [current.previousRun] : [])].filter(Boolean) : [];
  let key = null;
  let outlook = null;
  let latestDate = null;
  for (const run of runs) {
    const candidateKey = `v6/forecast/${run}/outlook/${region}`;
    const candidate = await cachedJson(bucket, `${candidateKey}.json`, 0);
    if (run === current.run) latestDate = candidate?.date;
    if (candidate?.date === requestedDate && candidate.run === run && await bucket.head(`${candidateKey}.png`)) {
      key = candidateKey;
      outlook = candidate;
      break;
    }
  }
  const ready = outlook !== null;
  const sentence = ready ? (forTomorrow ? outlook.sentence : outlook.sentence.replace(' tomorrow, ', ' on ').replace(', will be in and around ', ', in and around ')) : null;
  const image = ready ? `${url.origin}/data/${key}.png` : null;
  const fullDate = outlookDate.toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const title = `${settings.name}: nice weather outlook for ${fullDate} | Nice!`;
  const description = ready ? sentence : forTomorrow
    ? `Tomorrow’s nice weather outlook for ${settings.name} is being refreshed.`
    : `The nice weather outlook for ${settings.name} on ${fullDate} is unavailable.`;
  const navigation = Object.entries(OUTLOOK_REGIONS).map(([word, area]) => `<a href="/outlook/${word}"${word === region ? ' aria-current="page"' : ''}>${area.name}</a>`).join('');
  const dayInCurrentForecast = current ? Math.round((outlookDate - new Date(`${current.firstDate}T12:00:00Z`)) / 86400000) : -1;
  const explore = dayInCurrentForecast >= 0 && dayInCurrentForecast < current.days
    ? `<a href="/@${settings.centre}/${requestedDate}">Explore ${forTomorrow ? 'tomorrow' : 'this date'}</a>` : '';
  const content = ready ? `
    <p class="eyebrow">${settings.name} · ${escapeHtml(fullDate)}${forTomorrow ? ' · Tomorrow' : ''}</p>
    <h1>${escapeHtml(sentence)}</h1>
    <img class="poster" src="${escapeHtml(image)}" width="1200" height="630" alt="${escapeHtml(sentence)} Map coloured by the day’s nice weather scores." />
    <div class="actions">
      <button id="share-image" type="button" disabled>Preparing image…</button>
      <a href="${escapeHtml(outlook.fullImage ?? image)}" download="nice-weather-${region}-${outlook.date}.png">Download image</a>
      ${explore}
    </div>
    <p class="note">Places have at least ${(outlook.minimumPopulation ?? 10000).toLocaleString('en-GB')} residents and are at least 250 km apart. Ranked by nice days plus perfect days for the default taste; a perfect day counts twice. Ties go to the higher score, then the larger place. Forecast from ECMWF. Dates use UTC.</p>
    <p class="status" id="copy-status" role="status"></p>
    <script>
      const shareImage = ${shareImage.toString()};
      const shareButton = document.getElementById('share-image');
      const status = document.getElementById('copy-status');
      const sentence = document.querySelector('h1').textContent + '\\n' + document.querySelector('link[rel="canonical"]').href;
      let image;
      fetch(document.querySelector('.poster').src).then(response => {
        if (!response.ok) throw new Error('Image unavailable');
        return response.blob();
      }).then(blob => {
        image = blob;
        shareButton.textContent = 'Share image';
        shareButton.disabled = false;
      }).catch(() => {
        shareButton.textContent = 'Share image';
        status.textContent = 'Could not load the image. Please reload to try again.';
      });
      shareButton.addEventListener('click', async () => {
        shareButton.disabled = true;
        try {
          const result = await shareImage(image, sentence, 'nice-weather-${region}-${outlook.date}.png');
          status.textContent = result === 'shared' ? 'Shared.' : 'Image and sentence copied. Paste them into your post.';
        } catch (error) {
          if (error.name !== 'AbortError') {
            status.textContent = 'Could not share the image. Download it above; the sentence is ready to copy.';
            const field = document.createElement('textarea');
            field.value = sentence;
            field.readOnly = true;
            field.setAttribute('aria-label', 'Sentence to share with the image');
            status.append(field);
          }
        } finally { shareButton.disabled = false; }
      });
    </script>` : `
    <div class="unavailable"><p class="eyebrow">${settings.name} · ${escapeHtml(fullDate)}</p>
    <h1>${forTomorrow ? 'Tomorrow’s outlook is being refreshed.' : 'This dated outlook is unavailable.'}</h1>
    <p class="note">${forTomorrow ? `${latestDate ? `The latest outlook was for ${escapeHtml(latestDate)}. ` : ''}Please check back after the daily forecast refresh.` : `This link is for ${escapeHtml(fullDate)}. Its forecast is no longer available.`}</p>
    <div class="actions"><a href="${forTomorrow ? '/' : `/outlook/${region}`}">${forTomorrow ? 'Explore the weather map' : 'See the current outlook'}</a></div></div>`;
  const siteStylesheets = ((await (await serveAsset('/method', request)).text()).match(/<link rel="stylesheet"[^>]*>/g) ?? []).join('');
  const html = withPreview(`<!doctype html><html lang="en-GB"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><meta name="color-scheme" content="dark light" /><title>Nice!</title>${siteStylesheets}<style>${OUTLOOK_STYLE}</style></head>
    <body><main><header><a class="brand" href="/" aria-label="Nice! weather map">Nice!</a><nav aria-label="Outlook region">${navigation}</nav></header>${content}</main></body></html>`,
  { title, description, image, url: `${url.origin}/outlook/${region}?date=${requestedDate}` });
  return new Response(request.method === 'HEAD' ? null : html, {
    status: ready ? 200 : 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...(!ready ? { 'Retry-After': '300' } : {}) },
  });
}

// ---------------------------------------------------------------- HTTP

function json(value, cacheSeconds = 0) {
  return Response.json(value, { headers: { 'Cache-Control': cacheSeconds ? `public, max-age=${cacheSeconds}` : 'no-store' } });
}

const mediaTypes = { '.json': 'application/json', '.png': 'image/png', '.bin': 'application/octet-stream', '.tsv': 'text/tab-separated-values; charset=utf-8' };

async function serveData(request, bucket, key) {
  const object = await bucket.get(key);
  if (!object) return new Response('Not found', { status: 404 });
  const mutable = key.endsWith('current.json') || key.startsWith('runner/') || key.includes('/outlook/');
  return new Response(request.method === 'HEAD' ? null : object.body, {
    headers: {
      'Content-Type': mediaTypes[key.slice(key.lastIndexOf('.'))] ?? 'application/octet-stream',
      'Cache-Control': mutable ? 'public, max-age=60' : IMMUTABLE,
      ETag: object.httpEtag,
    },
  });
}

/** Removes forecast runs that are neither the current nor the previous run. */
async function prune(bucket) {
  const prefix = 'v6/forecast/';
  const pointer = `${prefix}current.json`;
  const index = await cachedJson(bucket, pointer, 0);
  if (!index) return json({ removed: 0 });
  const keep = [index.run, index.previousRun].filter(Boolean).map((run) => `${prefix}${run}/`);
  let removed = 0;
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    const expired = page.objects.map((object) => object.key).filter((key) => key !== pointer && !keep.some((kept) => key.startsWith(kept)));
    if (expired.length) await bucket.delete(expired);
    removed += expired.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return json({ removed });
}

export async function handleRequest(request, env, serveAsset) {
  const url = new URL(request.url);
  let bucket = env.WEATHER;

  if (url.pathname === '/mcp' && request.method === 'POST') return siteTool(request, env);

  if (url.pathname.startsWith('/__publish/') || url.pathname === '/__prune') {
    const ownerPublisher = env.WEATHER_PUBLISH_TOKEN && request.headers.get('Authorization') === `Bearer ${env.WEATHER_PUBLISH_TOKEN}`;
    const forecastPublisher = env.WEATHER_PUBLISH_TOKEN && await isForecastPublisher(request, env);
    if (!ownerPublisher && !forecastPublisher) return new Response('Not found', { status: 404 });
    if (url.pathname === '/__prune' && request.method === 'POST') return prune(bucket);
    const key = url.pathname.slice('/__publish/'.length);
    if (request.method !== 'PUT') return new Response('Method not allowed', { status: 405 });
    if (forecastPublisher && !key.startsWith('v6/forecast/')) return new Response('Not found', { status: 404 });
    const body = request.headers.get('Content-Encoding') === 'gzip'
      ? await new Response(request.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
      : request.body;
    await bucket.put(key, body);
    memo.delete(key);
    weatherFiles.delete(key);
    if (key.startsWith('v6/fine/') || key.startsWith('fine-')) fineLoaders.delete(bucket);
    if (key === 'v6/fine-map/current.json') {fineMapLoaders = new WeakMap();fineLoaders = new WeakMap();}
    if (key.startsWith('v6/named/') || key.startsWith('named-') || key === 'v6/forecast/current.json') {
      namedLoaders.delete(bucket);
      namedLoaders.delete(releaseStorage(bucket));
    }
    if (key === 'places.tsv') placesPromise = undefined;
    return new Response(null, { status: 201 });
  }
  bucket = releaseStorage(bucket);
  if (request.method !== 'GET' && request.method !== 'HEAD' && !(request.method === 'POST' && url.pathname === '/api/named/points')) return new Response('Method not allowed', { status: 405 });

  if (url.pathname === '/api/fine-map') return json({configuration: await fineMaps(bucket).configuration()}, 60);
  const fineMapTile = /^\/api\/fine-map\/tile\/([a-f0-9]{32})\/(\d+)\/(\d+)$/.exec(url.pathname);
  if (fineMapTile) {
    const configuration = await fineMaps(bucket).configuration();
    if (!configuration || configuration.generation !== fineMapTile[1]) return new Response(null, {status: 404});
    const row = Number(fineMapTile[2]), column = Number(fineMapTile[3]);
    if (row > 84 || column > 168) return new Response(null, {status: 404});
    const encoding = configuration.transportEncoding === 'br' ? 'br' : 'gzip';
    const object = await bucket.get(`${configuration.root}/counts/${row}-${column}.bin.${encoding === 'br' ? 'br' : 'gz'}`);
    if (!object) return new Response(null, {status: 204, headers: {'Cache-Control': IMMUTABLE}});
    return new Response(request.method === 'HEAD' ? null : object.body, {headers: {'Content-Type': 'application/vnd.niceweather.counts', 'Content-Encoding': encoding, 'Cache-Control': IMMUTABLE, ETag: object.httpEtag, 'X-Fine-Generation': configuration.generation}});
  }

  if (/^\/api\/fine\/labels-[12]\.json$/.test(url.pathname)) {
    const configuration = await namedPlaces(bucket).configuration() ?? await finePlaces(bucket).configuration();
    const filename = url.pathname.slice('/api/fine/'.length);
    const object = await bucket.get(`${configuration?.labelsRoot ?? 'v6'}/${filename}`);
    if (!object) return new Response('City labels unavailable', {status: 503});
    return new Response(request.method === 'HEAD' ? null : object.body, {
      headers: {'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60'},
    });
  }
  if (url.pathname.startsWith('/data/')) {
    const key = decodeURIComponent(url.pathname.slice('/data/'.length));
    if (key.split('/').some((part) => !part || part === '.' || part === '..')) return new Response('Not found', { status: 404 });
    return serveData(request, bucket, key);
  }
  if (url.pathname.startsWith('/outlook/')) return outlookPage(request, bucket, url, serveAsset);
  if (url.pathname === '/api/named') {
    const configuration = await namedPlaces(bucket).configuration();
    return json({enabled: Boolean(configuration), configuration}, 60);
  }
  if (url.pathname === '/api/named/points') {
    if (request.method !== 'POST') return new Response('Use POST', {status: 405});
    const query = await request.json();
    if (!['climate', 'forecast'].includes(query.kind) || !Array.isArray(query.points) || query.points.length > 8192
      || query.points.some(point => !Array.isArray(point) || point.length !== 2 || !Number.isFinite(point[0]) || !Number.isFinite(point[1]) || Math.abs(point[0]) > 90 || Math.abs(point[1]) > 180)) return new Response('Bad named-place points', {status: 400});
    const bytes = await namedPlaces(bucket).points(query.points.map(([latitude, longitude]) => ({latitude, longitude})), {kind: query.kind});
    if (!bytes) return new Response(null, {status: 204});
    const body = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Response(body, {headers: {'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store'}});
  }
  if (url.pathname === '/api/named/place') {
    const latitude = Number(url.searchParams.get('lat')), longitude = Number(url.searchParams.get('lon'));
    if (!url.searchParams.has('lat') || !url.searchParams.has('lon') || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return new Response('Bad coordinates', {status: 400});
    if (url.searchParams.get('kind') !== 'climate') return new Response('Unknown place data', {status: 400});
    const row = await namedPlaces(bucket).load(latitude, longitude);
    return json(row ? {months: row.months} : null, 60);
  }
  if (url.pathname === '/preview/share.png') {
    const view = await viewFromPath(bucket, url.searchParams.get('path') ?? '/');
    if (!view) return new Response('Place not found', {status: 404});
    const period = view.period ?? {word: 'next-14-days', kind: 'forecast', when: 'over the next 14 days'};
    const current = period.kind === 'forecast' ? await cachedJson(bucket, 'v6/forecast/current.json', 60) : null;
    const imageKey = period.kind === 'forecast'
      ? current && `v6/forecast/${current.run}/scores-typical-day-${period.day === undefined ? 'all' : `day-${String(period.day).padStart(2, '0')}`}.png`
      : `v6/climate/scores-typical-day-${period.word}.png`;
    const [scoreImage, judgement] = await Promise.all([
      imageKey ? bucket.get(imageKey) : null,
      view.place ? defaultPeriodJudgement(bucket, view.place.latitude, view.place.longitude, period) : null,
    ]);
    if (!scoreImage) return new Response('Weather image unavailable', {status: 503});
    let dates = `${period.when[0].toUpperCase()}${period.when.slice(1)}, typical weather`;
    if (current) {
      const date = day => {const value = new Date(`${current.firstDate}T12:00:00Z`); value.setUTCDate(value.getUTCDate() + day); return value.toLocaleDateString('en-GB', {day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC'});};
      dates = period.day === undefined ? `${date(0)} to ${date((current.days ?? 14) - 1)}` : date(period.day);
    }
    const map = await previewMap(await decodeScorePng(new Uint8Array(await scoreImage.arrayBuffer())), view.place);
    const image = await shareImagePng({title: view.place ? sharePlaceTitle(view.place) : 'Where in the world is the weather nice?', dates, numbers: judgement ?? undefined, map,
      detail: 'Colours show the typical day. Find your nice weather.'});
    return new Response(image, {headers: {'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=60'}});
  }
  if (url.pathname === '/preview/named.png' || url.pathname === '/preview/fine.png') {
    return Response.redirect(`${url.origin}/preview/share.png?path=${encodeURIComponent(url.searchParams.get('path') ?? '/')}`, 302);
  }
  if (url.pathname === '/api/home') {
    // Cloudflare's request metadata, when Sites supplies it. Never trust client headers or cache a home.
    const latitude = Number(request.cf?.latitude);
    const longitude = Number(request.cf?.longitude);
    const home = request.cf?.latitude != null && request.cf?.longitude != null && Number.isFinite(latitude) && Number.isFinite(longitude)
      ? { name: request.cf.city || 'Your area', region: request.cf.country || '', latitude, longitude, slug: null }
      : null;
    return new Response(JSON.stringify(home), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' } });
  }
  if (url.pathname === '/api/fine/replay') {
    const fine = finePlaces(bucket);
    if (!url.searchParams.has('lat') && !url.searchParams.has('lon')) return json({enabled: await fine.enabled()}, 60);
    const latitude = Number(url.searchParams.get('lat')), longitude = Number(url.searchParams.get('lon'));
    if (!url.searchParams.has('lat') || !url.searchParams.has('lon') || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90) return new Response('Bad coordinates', {status: 400});
    const packet = await fine.load(latitude, longitude);
    if (!packet) return new Response('Fine place unavailable', {status: 404, headers: {'Cache-Control': 'public, max-age=60'}});
    const bytes = encodeFinePlacePacket(packet);
    const body = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Response(request.method === 'HEAD' ? null : body, {headers: {
      'Content-Type': 'application/vnd.niceweather.place', 'Content-Encoding': 'gzip',
      'Cache-Control': 'public, max-age=60', 'X-Fine-Generation': packet.replay.generation,
      'X-Fine-Evening-Model': packet.eveningModel,
    }});
  }
  if (url.pathname === '/api/place') {
    const latitudeText = url.searchParams.get('lat'), longitudeText = url.searchParams.get('lon');
    const requestedLatitude = Number(latitudeText), requestedLongitude = Number(longitudeText);
    if (!latitudeText?.trim() || !longitudeText?.trim() || !Number.isFinite(requestedLatitude) || !Number.isFinite(requestedLongitude) || Math.abs(requestedLatitude) > 90 || Math.abs(requestedLongitude) > 180) return new Response('Supply lat and lon in degrees', { status: 400 });
    const periodWord = url.searchParams.get('period') ?? 'year';
    const requestedPeriod = periodFromWord(periodWord);
    if (!requestedPeriod) return new Response('Unknown period', {status: 400});
    const period = await datedPeriod(bucket, requestedPeriod);
    if (!period) return new Response('Forecast date unavailable', {status: 404});
    const where = await placeForPoint(bucket, requestedLatitude, requestedLongitude);
    const {latitude, longitude} = where;
    const fine = finePlaces(bucket);
    const [months, fineEnabled, named] = await Promise.all([typicalYearForPlace(bucket, latitude, longitude), fine.enabled(), namedPlaces(bucket).load(latitude, longitude, period)]);
    const namedJudgement = named && period ? namedPlaceNumbers(named, period) : null;
    let judgement;
    if (period.kind === 'climate' && await fineMaps(bucket).configuration()) judgement = await defaultPeriodJudgement(bucket, latitude, longitude, period);
    else if (namedJudgement) judgement = period.kind === 'forecast' ? await defaultPeriodJudgement(bucket, latitude, longitude, period) : namedJudgement;
    else if (period) judgement = await defaultPeriodJudgement(bucket, latitude, longitude, period);
    let monthJudgements;
    if (period.kind === 'climate' && await fineMaps(bucket).configuration()) {
      const packet = await fine.load(latitude, longitude);
      if (packet) monthJudgements = await Promise.all(Array.from({length: 12}, async (_, index) => {
        const monthlyPeriod = {kind: 'month', month: index + 1};
        const numbers = await fineMaps(bucket).numbers(latitude, longitude, monthlyPeriod);
        return {...placeNumbers(packet, monthlyPeriod), ...numbers};
      }));
    }
    const overviewMonths = named ? await overviewYearForPlace(bucket, latitude, longitude) : undefined;
    return json({ ...where, latitude, longitude, requestedPoint: {latitude: requestedLatitude, longitude: requestedLongitude}, period: {word: period.word, kind: period.kind, when: period.when, ...(period.date ? {date: period.date} : {})}, card: judgement ? placeCardSummary(where, judgement, period) : null, months, judgement, ...(monthJudgements ? {monthJudgements} : {}), ...(overviewMonths ? {overviewMonths} : {}), ...(namedJudgement ? {namedDefault: true, ...(period.kind === 'climate' ? {resolutionArcSeconds: 30} : {})} : fineEnabled ? { resolutionArcSeconds: 30, fineReplay: true } : {}) }, 60);
  }
  if (url.pathname === '/api/search') return json(await search(bucket, url.searchParams.get('q') ?? ''), 86400);
  if (url.pathname.startsWith('/api/slug/')) {
    const { bySlug } = await loadPlaces(bucket);
    const place = bySlug.get(decodeURIComponent(url.pathname.slice('/api/slug/'.length)));
    if (!place) return new Response('Not found', { status: 404 });
    return json({ name: place.name, region: place.region, latitude: place.latitude, longitude: place.longitude, slug: place.slug }, 86400);
  }
  const isAppPath = (url.pathname.startsWith('/@') || !/\.[a-z0-9]+$/i.test(url.pathname)) && !url.pathname.startsWith('/api/');
  if (url.pathname === '/method') {
    const page = await serveAsset('/method', request);
    if (request.method === 'HEAD') return page;
    const configuration = await namedPlaces(bucket).configuration() ?? await finePlaces(bucket).configuration();
    return configuration?.attribution ? new Response(fineMethodHtml(await page.text(), configuration), {status: page.status, headers: page.headers}) : page;
  }
  if (isAppPath && url.pathname !== '/method') {
    const view = await viewFromPath(bucket, url.pathname);
    const page = await serveAsset('/index.html', request);
    if (request.method === 'HEAD') return new Response(null, { status: view ? page.status : 404, headers: page.headers });
    const html = await page.text();
    if (!view) return new Response(`<!doctype html><html lang="en-GB"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Place not found | Nice!</title><style>body{font:20px/1.5 system-ui;max-width:36rem;margin:15vh auto;padding:24px;background:#f0ecdd;color:#101419}h1{font-size:72px;margin:0}a{color:inherit}</style><h1>Nice!</h1><p>Place not found.</p><p><a href="/">Search for a place on the map</a></p></html>`, { status: 404, headers: page.headers });
    return new Response(withPreview(html, await previewFor(bucket, url.origin, url.pathname, view, url.search)), { headers: page.headers });
  }
  return serveAsset(url.pathname, request);
}

function serveEmbeddedAsset(pathname, request) {
  const asset = WEB_ASSETS[pathname] ?? WEB_ASSETS[`${pathname}.html`] ?? WEB_ASSETS['/index.html'];
  const page = asset === WEB_ASSETS['/index.html'];
  const bytes = Uint8Array.from(atob(asset.data), (character) => character.charCodeAt(0));
  return new Response(request.method === 'HEAD' ? null : bytes, {
    headers: { 'Content-Type': asset.type, 'Cache-Control': page ? 'no-cache' : IMMUTABLE, 'X-Content-Type-Options': 'nosniff' },
  });
}

function referralSource(request) {
  const referrer = request.headers.get('referer');
  if (!referrer) return 'unknown';
  let url;
  try { url = new URL(referrer); } catch { return 'unknown'; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'unknown';
  const host = url.hostname.replace(/\.$/, '');
  if (host === new URL(request.url).hostname) return 'internal';
  if (/(^|\.)google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(host)) return 'google';
  const sources = {
    'x.com': 'x', 'twitter.com': 'x', 't.co': 'x', 'bing.com': 'bing',
    'duckduckgo.com': 'duckduckgo', 'github.com': 'github', 'linkedin.com': 'linkedin',
    'lnkd.in': 'linkedin', 'reddit.com': 'reddit', 'redd.it': 'reddit',
    'ycombinator.com': 'hackernews', 'chatgpt.com': 'chatgpt', 'perplexity.ai': 'perplexity',
    'claude.ai': 'claude', 'facebook.com': 'facebook', 'instagram.com': 'instagram',
    'youtube.com': 'youtube', 'youtu.be': 'youtube',
  };
  if (host === 'chat.openai.com') return 'chatgpt';
  const domain = host.split('.').slice(-2).join('.');
  return Object.hasOwn(sources, domain) ? sources[domain] : 'other';
}

function countPage(request, response, ctx) {
  if (!ctx || request.method !== 'GET' || response.status !== 200 ||
      !/^text\/html\b/i.test(response.headers.get('content-type') || '')) return;
  const { headers } = request;
  const destination = headers.get('sec-fetch-dest');
  if ((destination && destination !== 'document') || headers.has('next-router-prefetch') ||
      ['purpose', 'sec-purpose', 'x-purpose', 'x-moz'].some(key => /prefetch|prerender|preview/i.test(headers.get(key) || ''))) return;
  const ua = headers.get('user-agent') || '';
  const automated = /bot|crawl|spider|preview|headless|lighthouse|httpclient|facebookexternalhit|fetcher|curl|wget|python|monitor|scanner|censys|chatgpt-user|claude-user|perplexity|google-extended|bytespider|slack|discord|whatsapp|telegram|skypeuripreview|meta-external|embedly|iframely|unfurl|linkexpander/i;
  const kind = /Mozilla\//i.test(ua) && !automated.test(ua) ? 'human' : 'bot';
  const code = request.cf?.country || headers.get('cf-ipcountry') || '';
  const country = /^[A-Z]{2}$/.test(code) && code !== 'XX' ? code : 'ZZ';
  const endpoint = 'https://jjpcodes.com/_site-count/nice/' + referralSource(request) + '/' + kind + '/' + country;
  ctx.waitUntil(fetch(endpoint, {
    redirect: 'manual',
    headers: { 'CF-Connecting-IP': '192.0.2.1', 'X-Forwarded-For': '192.0.2.1', 'X-Real-IP': '192.0.2.1' },
  }).catch(() => {}));
}

export default {
  async fetch(request, env, ctx) {
    const response = await handleRequest(request, env, serveEmbeddedAsset);
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/api/') && (path.startsWith('/@') || !/\.[a-z0-9]+$/i.test(path) || path === '/index.html' || path === '/method.html')) {
      countPage(request, response, ctx);
    }
    return response;
  },
};
