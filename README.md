# Location Insights

Search a place → backend calls Google Geocoding, then Wikipedia (photo, description, nearby attractions) and Open-Meteo (weather) → result stored in Firestore → dashboard shows table, map, stats, chart and API log.
The frontend **never** calls Google's data APIs or Firestore; it only calls this backend (the Maps JS library is loaded in the browser purely to draw the map).

## Architecture
```
frontend (HTML/JS, Chart.js, Google Map)  →  backend (Express)  →  Google Geocoding / Places
                                                      ↓
                                         Firestore: locations, api_logs
```
Express also serves `frontend/` statically, so one process runs everything.

## Setup
1. Firebase console → create project → Firestore (production mode) → Project settings → Service accounts → **Generate new private key** → save as `backend/serviceAccount.json`.
2. Google Cloud: enable **Geocoding API**, **Places API**, **Maps JavaScript API**. Create two keys: a *server key* (restrict to Geocoding + Places, by IP) and a *browser key* (Maps JavaScript only, restrict by HTTP referrer). Set a budget alert.
3. ```
   cd backend
   cp .env.example .env     # fill in keys
   npm install
   npm start                # http://localhost:3000
   ```
Firestore may ask you to create an index the first time (the error contains a link); follow it.

## Environment variables
See `backend/.env.example`: `PORT`, `GOOGLE_API_KEY`, `GOOGLE_MAPS_BROWSER_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`.

## API
| Method | Path | Description |
|---|---|---|
| POST | `/api/locations` | body `{"query":"Eiffel Tower"}` → 201 with the stored entry (200 + `"cached":true` on repeat) |
| GET | `/api/locations?search=paris` | list, optional filter |
| GET | `/api/locations/:id` | one entry (404 if missing) |
| DELETE | `/api/locations/:id` | 204 |
| GET | `/api/stats` | totals, success rate, avg response time, entriesPerDay, topCities |
| GET | `/api/logs` | latest 100 Google API calls |

| GET | `/api/locations/:id/weather` | 3-day weather forecast for a stored location |
Sample `POST /api/locations` response:
```json
{"id":"abc123","query":"Eiffel Tower","formattedAddress":"Champ de Mars, 5 Av. Anatole France, 75007 Paris, France",
 "lat":48.8584,"lng":2.2945,"placeId":"ChIJ...","city":"Paris","country":"France",
 "nearbyPlaces":[{"name":"Tour Eiffel","types":["tourist_attraction"]}],"apiStatus":"OK","createdAt":"2026-12-10T08:00:00.000Z"}
```
Errors: `400` invalid input, `404` no results, `502` Google error, `500` server error — all `{"error":"message"}`.

## Firestore structure
- `locations/{id}`: query, queryNormalized, formattedAddress, lat, lng, placeId, city, country, apiStatus, createdAt, photoUrl, description, wikiUrl, nearbyPlaces[].
- `api_logs/{id}`: endpoint, status, responseTimeMs, createdAt

## Bonus done
Caching of repeated queries. 

## What I would improve with more time

- **Authentication:** protect the dashboard with Firebase Authentication so only logged-in users can view or delete entries.
- **Testing:** add unit tests for the API (Jest + Supertest) with mocked Google, Wikipedia and Open-Meteo responses.
- **Docker and deployment:** add a Dockerfile and deploy to Render or Firebase Hosting so the app has a live link.
- **Performance and safety:** add pagination for large tables, rate limiting on the API, and cache weather results for a few minutes.

