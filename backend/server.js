require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const admin = require('firebase-admin');

admin.initializeApp({ credential: admin.credential.applicationDefault() });
const db = admin.firestore();
const locations = db.collection('locations');
const apiLogs = db.collection('api_logs');
const KEY = process.env.GOOGLE_API_KEY;

const app = express();
app.use(cors());
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, '..', 'frontend')));

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e);
  res.status(e.status || 500).json({ error: e.message || 'Internal server error' });
});
const httpErr = (status, message) => Object.assign(new Error(message), { status });

// Calls Google and logs every outgoing call (endpoint, status, response time).
async function callGoogle(endpoint, params) {
  const url = `https://maps.googleapis.com/maps/api/${endpoint}/json?` +
    new URLSearchParams({ ...params, key: KEY });
  const start = Date.now();
  let status = 'NETWORK_ERROR', data = null;
  try {
    const r = await fetch(url);
    data = await r.json();
    status = data.status || `HTTP_${r.status}`;
  } catch (e) { /* status stays NETWORK_ERROR */ }
  await apiLogs.add({ endpoint, status, responseTimeMs: Date.now() - start,
    createdAt: admin.firestore.FieldValue.serverTimestamp() });
  return { status, data };
}

// Generic timed + logged call for non-Google APIs (Wikipedia, Open-Meteo).
// Retries up to 3 times when the API says "too many requests" (HTTP 429).
const UA = 'LocationInsights/1.0 (https://github.com/mlvcreativista-design/location-insights; internship demo)';
async function callJson(endpoint, url, tries = 3) {
  const start = Date.now();
  let status = 'NETWORK_ERROR', data = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA } });
      status = r.ok ? 'OK' : `HTTP_${r.status}`;
      if (r.ok) data = await r.json();
    } catch (e) { status = 'NETWORK_ERROR'; }
    if (status !== 'HTTP_429' || attempt === tries - 1) break;
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  await apiLogs.add({ endpoint, status, responseTimeMs: Date.now() - start,
    createdAt: admin.firestore.FieldValue.serverTimestamp() });
  return { status, data };
}

// Photo + short description from Wikipedia (tries a few search terms).
async function wikiInfo(terms) {
  let ok = true;
  for (const t of terms.filter(Boolean)) {
    const q = new URLSearchParams({ action: 'query', generator: 'search', gsrsearch: t, gsrlimit: '1',
      prop: 'pageimages|extracts|info', piprop: 'thumbnail', pithumbsize: '1000', exintro: '1',
      explaintext: '1', exsentences: '4', inprop: 'url', format: 'json' });
    const { status, data } = await callJson('wikipedia/search', `https://en.wikipedia.org/w/api.php?${q}`);
    if (status !== 'OK') ok = false;
    const page = data?.query?.pages && Object.values(data.query.pages)[0];
    if (page) return { wikiTitle: page.title, description: page.extract || null,
      photoUrl: page.thumbnail?.source || null, wikiUrl: page.fullurl || null, ok };
  }
  return { wikiTitle: null, description: null, photoUrl: null, wikiUrl: null, ok };
}

// Nearby attractions = Wikipedia articles within 10 km. Returns null if the call failed.
async function wikiNearby(lat, lng) {
  const q = new URLSearchParams({ action: 'query', list: 'geosearch', gscoord: `${lat}|${lng}`,
    gsradius: '10000', gslimit: '9', format: 'json' });
  const { status, data } = await callJson('wikipedia/geosearch', `https://en.wikipedia.org/w/api.php?${q}`);
  if (status !== 'OK') return null;
  return (data?.query?.geosearch || []).map((g) => ({ name: g.title, distanceM: Math.round(g.dist) }));
}

async function enrichPlace(query, city, lat, lng) {
  const [info, nearby] = await Promise.all([
    wikiInfo([query, query.split(',')[0], city]), wikiNearby(lat, lng)]);
  const { ok, ...rest } = info;
  return { ...rest, nearbyPlaces: nearby || [], enriched: ok && nearby !== null, enrichTriedAt: Date.now() };
}

const comp = (r, ...types) =>
  (r.address_components || []).find((c) => types.some((t) => c.types.includes(t)))?.long_name || null;
const serialize = (d) => {
  const x = d.data();
  return { id: d.id, ...x, createdAt: x.createdAt?.toDate().toISOString() || null };
};

app.get('/api/config', (_req, res) => res.json({ mapsKey: process.env.GOOGLE_MAPS_BROWSER_KEY || '' }));

app.post('/api/locations', wrap(async (req, res) => {
  const query = typeof req.body.query === 'string' ? req.body.query.trim() : '';
  if (query.length < 2 || query.length > 200) throw httpErr(400, 'query must be a string of 2-200 characters');
  if (!KEY) throw httpErr(500, 'Server is missing GOOGLE_API_KEY');

  // Bonus: cache - repeated query does not call Google again
  const hit = await locations.where('queryNormalized', '==', query.toLowerCase()).limit(1).get();
  if (!hit.empty) return res.json({ ...serialize(hit.docs[0]), cached: true });

  const geo = await callGoogle('geocode', { address: query });
  if (geo.status === 'ZERO_RESULTS') throw httpErr(404, 'No results found for that place');
  if (geo.status !== 'OK') throw httpErr(502, `Google Geocoding error: ${geo.status}`);
  const r = geo.data.results[0];
  const { lat, lng } = r.geometry.location;

  // Photo, description and nearby attractions (best-effort, never fails the request).
  const city = comp(r, 'locality', 'postal_town', 'administrative_area_level_2');
  const extra = await enrichPlace(query, city, lat, lng);

  const entry = {
    query, queryNormalized: query.toLowerCase(), formattedAddress: r.formatted_address,
    lat, lng, placeId: r.place_id,
    city: comp(r, 'locality', 'postal_town', 'administrative_area_level_2'),
    country: comp(r, 'country'), ...extra, apiStatus: geo.status,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  const ref = await locations.add(entry);
  res.status(201).json(serialize(await ref.get()));
}));

app.get('/api/locations', wrap(async (req, res) => {
  const snap = await locations.orderBy('createdAt', 'desc').limit(500).get();
  let items = snap.docs.map(serialize);
  const s = (req.query.search || '').toString().toLowerCase();
  if (s) items = items.filter((i) => [i.query, i.formattedAddress, i.city, i.country]
    .some((v) => (v || '').toLowerCase().includes(s)));
  res.json(items);
}));

app.get('/api/locations/:id', wrap(async (req, res) => {
  const d = await locations.doc(req.params.id).get();
  if (!d.exists) throw httpErr(404, 'Not found');
  const x = d.data();
  const missing = !x.enriched || !(x.nearbyPlaces || []).length;
  if (missing && (!x.enrichTriedAt || Date.now() - x.enrichTriedAt > 120000)) { // retry at most every 2 min
    const extra = await enrichPlace(x.query, x.city, x.lat, x.lng);
    const upd = { enrichTriedAt: Date.now(), enriched: extra.enriched || !!x.enriched };
    for (const k of ['wikiTitle', 'description', 'photoUrl', 'wikiUrl']) if (extra[k]) upd[k] = extra[k];
    if (extra.nearbyPlaces.length) upd.nearbyPlaces = extra.nearbyPlaces;
    await d.ref.update(upd);
    return res.json(serialize(await d.ref.get()));
  }
  res.json(serialize(d));
}));

// Backup weather provider (MET Norway: free, no key). Converted to the same shape as Open-Meteo.
const metCode = (s = '') => s.includes('thunder') ? 95 : /snow|sleet/.test(s) ? 73 : s.includes('showers') ? 80
  : s.includes('rain') ? 63 : s.includes('fog') ? 45 : s.startsWith('cloudy') ? 3 : s.startsWith('partlycloudy') ? 2
  : s.startsWith('fair') ? 1 : 0;
async function metWeather(lat, lng) {
  const url = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat.toFixed(4)}&lon=${lng.toFixed(4)}`;
  const { status, data } = await callJson('met-norway/forecast', url, 2);
  const ts = data?.properties?.timeseries;
  if (status !== 'OK' || !ts?.length) return null;
  const offsetMs = Math.round(lng / 15) * 3600000; // rough local time from longitude
  const sym = (e) => (e.data.next_1_hours || e.data.next_6_hours || e.data.next_12_hours)?.summary?.symbol_code || '';
  const now = ts[0].data.instant.details;
  const days = {};
  for (const e of ts) {
    const l = new Date(new Date(e.time).getTime() + offsetMs);
    const d = (days[l.toISOString().slice(0, 10)] ||= { temps: [], code: null, gap: 99 });
    d.temps.push(e.data.instant.details.air_temperature);
    const gap = Math.abs(l.getUTCHours() - 12); // use the symbol closest to midday
    if (gap < d.gap && sym(e)) { d.gap = gap; d.code = metCode(sym(e)); }
  }
  const keys = Object.keys(days).slice(0, 3);
  return {
    current: { temperature_2m: now.air_temperature, relative_humidity_2m: Math.round(now.relative_humidity ?? 0),
      wind_speed_10m: Math.round((now.wind_speed || 0) * 3.6), weather_code: metCode(sym(ts[0])) },
    daily: { time: keys, temperature_2m_max: keys.map((k) => Math.max(...days[k].temps)),
      temperature_2m_min: keys.map((k) => Math.min(...days[k].temps)), weather_code: keys.map((k) => days[k].code ?? 0) },
  };
}

app.get('/api/locations/:id/weather', wrap(async (req, res) => {
  const d = await locations.doc(req.params.id).get();
  if (!d.exists) throw httpErr(404, 'Not found');
  const x = d.data();
  // Weather is cached in Firestore for 1 hour (saves calls, avoids rate limits)
  if (x.weather && x.weatherAt && Date.now() - x.weatherAt < 60 * 60 * 1000) return res.json(x.weather);
  const url = 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
    latitude: x.lat, longitude: x.lng, timezone: 'auto', forecast_days: '3',
    current: 'temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code',
    daily: 'temperature_2m_max,temperature_2m_min,weather_code' });
  const w = await callJson('open-meteo/forecast', url, 1); // one try, then switch to the backup provider
  const weather = w.status === 'OK' ? { current: w.data.current, daily: w.data.daily } : await metWeather(x.lat, x.lng);
  if (weather) {
    await d.ref.update({ weather, weatherAt: Date.now() });
    return res.json(weather);
  }
  if (x.weather) return res.json(x.weather); // old data is better than nothing
  throw httpErr(502, 'Weather is busy right now. Please try again in a minute.');
}));

app.delete('/api/locations/:id', wrap(async (req, res) => {
  const ref = locations.doc(req.params.id);
  if (!(await ref.get()).exists) throw httpErr(404, 'Not found');
  await ref.delete();
  res.status(204).end();
}));

app.get('/api/logs', wrap(async (_req, res) => {
  const snap = await apiLogs.orderBy('createdAt', 'desc').limit(100).get();
  res.json(snap.docs.map((d) => { const x = d.data(); return { id: d.id, ...x, createdAt: x.createdAt?.toDate().toISOString() }; }));
}));

app.get('/api/stats', wrap(async (_req, res) => {
  const [locs, logs] = await Promise.all([locations.get(), apiLogs.get()]);
  const perDay = {}, cities = {};
  locs.docs.forEach((d) => {
    const x = d.data();
    const day = x.createdAt?.toDate().toISOString().slice(0, 10);
    if (day) perDay[day] = (perDay[day] || 0) + 1;
    if (x.city) cities[x.city] = (cities[x.city] || 0) + 1;
  });
  const l = logs.docs.map((d) => d.data());
  const ok = l.filter((x) => x.status === 'OK').length;
  res.json({
    totalEntries: locs.size, totalApiCalls: l.length,
    apiSuccessRate: l.length ? +(ok / l.length * 100).toFixed(1) : 0,
    avgResponseTimeMs: l.length ? Math.round(l.reduce((a, x) => a + x.responseTimeMs, 0) / l.length) : 0,
    entriesPerDay: Object.entries(perDay).sort().map(([date, count]) => ({ date, count })),
    topCities: Object.entries(cities).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([city, count]) => ({ city, count })),
  });
}));

app.listen(process.env.PORT || 3000, () => console.log('API running on port', process.env.PORT || 3000));
