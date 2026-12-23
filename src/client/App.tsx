import { useEffect, useRef, useState } from 'preact/hooks';
import type { BlendMode, Bundle } from '../shared/types';
import { TopBar } from './components/TopBar';
import { RightNow } from './components/RightNow';
import { Daily, type HourlyTab } from './components/Daily';
import { ForecastRange, type ModelChoice } from './components/ForecastRange';
import { PrecipTable } from './components/PrecipTable';
import { MoreInfo } from './components/MoreInfo';
import { MapPicker } from './components/MapPicker';
import { Alerts } from './components/Alerts';
import { SnowSummary } from './components/SnowSummary';
import { Elevation } from './components/Elevation';
import { Icon } from './icons';
import { withRuns } from '../shared/bundle';
import { loadBundle, type BundleSource } from './data';
import { fmtAgo, type Units } from './format';
import {
  dayFromHash,
  geolocate,
  loadFavorites,
  placeFromUrl,
  placeTitle,
  placeToSearch,
  reverseGeocode,
  samePlace,
  saveFavorites,
  terrainElevation,
  type Place,
} from './location';
import { dayStarts, nowIndex, type RangeMetric } from './metrics';

/** Open-Meteo's terse errors, in plain words. */
function friendlyError(message: string): string {
  if (/concurrent|rate|limit|429/i.test(message)) return 'the weather service is busy right now. Try again in a moment.';
  if (/fetch|network|load failed/i.test(message)) return 'the network request failed. Check your connection and try again.';
  return message;
}

const DEFAULT_PLACE: Place = { lat: 37.7749, lon: -122.4194, name: 'San Francisco', region: 'CA', countryCode: 'US' };
const UNITS_KEY = 'weather:units';
/** A forecast older than this (the Worker's cache time) is fetched again when the page is looked at. */
const REFRESH_AFTER_S = 15 * 60;

function storedUnits(): Units {
  try {
    return localStorage.getItem(UNITS_KEY) === 'metric' ? 'metric' : 'imperial';
  } catch {
    return 'imperial';
  }
}

function blendFromUrl(): BlendMode {
  const b = new URLSearchParams(location.search).get('blend');
  return b === 'median' || b === 'best_match' ? b : 'auto';
}

/** The page's URL for a place. `blend` (see README) stays in it from place to place. */
function urlFor(place: Place, blendMode: BlendMode, day = 0): string {
  const search = placeToSearch(place);
  const blend = blendMode === 'auto' ? '' : `${search ? '&' : '?'}blend=${blendMode}`;
  return `${location.pathname}${search}${blend}${day ? `#day${day}` : ''}`;
}

export function App() {
  const [place, setPlace] = useState<Place | null>(() => placeFromUrl());
  const [notice, setNotice] = useState<string | null>(null);
  const [units, setUnitsState] = useState<Units>(storedUnits);
  const [data, setData] = useState<{ bundle: Bundle; source: BundleSource; key: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [day, setDay] = useState(dayFromHash);
  const [tab, setTab] = useState<HourlyTab>('temp');
  const [model, setModel] = useState<ModelChoice>('all');
  const [rangeDays, setRangeDays] = useState(15);
  const [metric, setMetric] = useState<RangeMetric>('temp');
  const [tableDays, setTableDays] = useState(15);
  const [storm, setStorm] = useState(false);
  const [marker, setMarker] = useState<number | null>(null);
  const [favorites, setFavorites] = useState<Place[]>(loadFavorites);
  const [mapOpen, setMapOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Terrain elevation under the current point, for the elevation readout and as the default forecast elevation.
  const [terrain, setTerrain] = useState<{ key: string; m: number | null } | null>(null);
  const [blendMode, setBlendMode] = useState<BlendMode>(blendFromUrl);
  // The last "Current Location" place, for the Back button, and a counter that lets a newer choice of place win over a slow geolocation.
  const mine = useRef<Place | null>(null);
  const choice = useRef(0);

  const setUnits = (u: Units) => {
    setUnitsState(u);
    try {
      localStorage.setItem(UNITS_KEY, u);
    } catch {
      // Not persisted in private mode.
    }
  };

  const useMyLocation = async () => {
    setNotice(null);
    const turn = ++choice.current;
    try {
      const { lat, lon } = await geolocate();
      const info = await reverseGeocode(lat, lon);
      if (turn !== choice.current) return;
      mine.current = { lat, lon, ...info, mine: true };
      const url = urlFor(mine.current, blendMode);
      if (url !== location.pathname + location.search) history.pushState(null, '', url);
      setPlace(mine.current);
      setDay(0);
      setMarker(null);
    } catch (e) {
      if (turn !== choice.current) return;
      setNotice(`Couldn't get your location (${e instanceof Error ? e.message : e}). Search for any place above.`);
      setPlace((p) => p ?? DEFAULT_PLACE);
    }
  };

  useEffect(() => {
    if (!place) useMyLocation();
    const onPop = () => {
      // A URL without a place is the current-location page.
      const p = placeFromUrl() ?? mine.current;
      choice.current++;
      setBlendMode(blendFromUrl());
      if (!p) return void useMyLocation();
      setPlace(p);
      setDay(dayFromHash());
      setMarker(null);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const pointKey = place ? `${place.lat.toFixed(5)},${place.lon.toFixed(5)}` : '';
  useEffect(() => {
    if (!place) return;
    let cancelled = false;
    terrainElevation(place.lat, place.lon).then((m) => !cancelled && setTerrain({ key: pointKey, m }));
    return () => {
      cancelled = true;
    };
  }, [pointKey]);

  // The forecast is always for an explicit elevation: the place's own (listed or chosen), else the terrain under the point.
  const terrainHere = terrain?.key === pointKey ? terrain.m : undefined;
  const forecastElevation = place?.elevation ?? (terrainHere === undefined ? undefined : terrainHere);
  const elevationSource = place?.elevation != null ? (place.elevationSource ?? 'listed') : 'terrain';
  const key = place && forecastElevation !== undefined ? `${pointKey},${forecastElevation == null ? 'terrain' : Math.round(forecastElevation)},${blendMode}` : '';
  const loadKey = key && `${key}#${attempt}`;
  const lastLoad = useRef(0);
  const shownRef = useRef<typeof data>(null);
  useEffect(() => {
    if (!place || !key) return;
    lastLoad.current = Date.now();
    const ctrl = new AbortController();
    const cancelled = () => ctrl.signal.aborted;
    setLoading(true);
    setFailure(null);
    loadBundle(place.lat, place.lon, forecastElevation ?? null, blendMode, ctrl.signal, (r) => {
      if (cancelled()) return;
      const shown = shownRef.current;
      const same = shown?.key === key ? shown.bundle : null;
      // A page left open past midnight: days and hours are counted from the new day's start.
      const hours = same ? (r.bundle.grid.start - same.grid.start) / r.bundle.grid.step : 0;
      if (hours > 0) {
        setDay((d) => Math.max(0, d - Math.round(hours / 24)));
        setMarker((m) => (m == null || m < hours ? null : m - hours));
      }
      // Reloading a place keeps the runs on screen until as many new ones arrive.
      const keep = same && r.bundle.runsStatus !== 'complete' && same.runs.length > r.bundle.runs.length;
      const next = { ...r, bundle: keep ? withRuns(r.bundle, same) : r.bundle, key };
      shownRef.current = next;
      setData(next);
    })
      .catch((e) => !cancelled() && setFailure({ key, message: e instanceof Error ? e.message : String(e) }))
      .finally(() => !cancelled() && setLoading(false));
    return () => ctrl.abort();
  }, [loadKey]);

  // A page left open (a phone tab, a laptop asleep) refreshes when it's looked at again, rather than showing an old forecast.
  useEffect(() => {
    const check = () => {
      if (document.visibilityState !== 'visible' || !data || loading) return;
      const stale = Date.now() / 1000 - data.bundle.generatedAt > REFRESH_AFTER_S;
      if (stale && Date.now() - lastLoad.current > REFRESH_AFTER_S * 1000) setAttempt((n) => n + 1);
    };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    const t = setInterval(check, 60_000);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', check);
      clearInterval(t);
    };
  }, [data, loading]);

  const changeElevation = (m: number | null) => {
    if (!place) return;
    const next: Place = m == null ? { ...place, elevation: undefined, elevationSource: undefined } : { ...place, elevation: Math.round(m * 10) / 10, elevationSource: 'custom' };
    setPlace(next);
  };

  // Keep the URL shareable: place in the query, selected day in the hash.
  useEffect(() => {
    if (!place) return;
    const url = urlFor(place, blendMode, day);
    if (url !== location.pathname + location.search + location.hash) history.replaceState(null, '', url);
    document.title = place.mine ? 'Current Location | Isobar' : `${placeTitle(place)} | Isobar`;
  }, [place, day, blendMode]);

  const pick = (p: Place) => {
    choice.current++;
    setNotice(null);
    setPlace(p);
    setDay(0);
    setMarker(null);
    setMapOpen(false);
    history.pushState(null, '', urlFor(p, blendMode));
  };

  const isFav = place ? favorites.some((f) => samePlace(f, place)) : false;
  const toggleFav = () => {
    if (!place) return;
    const fav: Place = { ...place, mine: false };
    const next = isFav ? favorites.filter((f) => !samePlace(f, place)) : [...favorites, fav];
    setFavorites(next);
    saveFavorites(next);
  };

  const error = failure?.key === key ? failure.message : null;
  // Another place's forecast stays up, dimmed, only while this one loads; if it fails, showing it here would be wrong.
  const stale = !!data && data.key !== key;
  const bundle = stale && error ? undefined : data?.bundle;
  const selectDay = (d: number) => {
    setDay(d);
    if (bundle) {
      // Move the Model Spread marker to the middle of that day's daytime period (or now, for today).
      setMarker(d === 0 ? nowIndex(bundle) : dayStarts(bundle)[d] + 12);
    }
  };
  const markerHour = bundle ? (marker ?? nowIndex(bundle)) : 0;

  return (
    <>
      <TopBar onPick={pick} onMyLocation={useMyLocation} onMap={() => setMapOpen(true)} isMine={!!place?.mine} favorites={favorites} units={units} onUnits={setUnits} />
      <MapPicker open={mapOpen} onClose={() => setMapOpen(false)} onPick={pick} current={place} favorites={favorites} units={units} />
      <main class="page">
        {place && (
          <div class="titlebar">
            <div>
              <h1>{place.mine ? 'Current Location' : placeTitle(place)}</h1>
              <div class="subtitle">
                <Icon name="pin" size={15} />
                <button class="linkbtn subtitle-link" onClick={() => setMapOpen(true)} title="Choose a point on the map">
                  {place.mine ? `${placeTitle(place)} · ` : ''}
                  {place.lat.toFixed(4)}, {place.lon.toFixed(4)} <Icon name="map" size={14} />
                </button>
              </div>
            </div>
            <Elevation
              forecast={forecastElevation ?? null}
              source={elevationSource}
              terrain={terrainHere ?? null}
              placeName={place.name}
              units={units}
              onChange={changeElevation}
            />
            <button class="iconbtn" onClick={toggleFav} aria-label={isFav ? 'Remove from favorites' : 'Add to favorites'} title={isFav ? 'Remove from favorites' : 'Add to favorites'}>
              <Icon name={isFav ? 'starFilled' : 'star'} size={26} />
            </button>
          </div>
        )}
        {notice && <div class="banner">{notice}</div>}
        {place && <Alerts lat={place.lat} lon={place.lon} tz={stale || !bundle ? Intl.DateTimeFormat().resolvedOptions().timeZone : bundle.location.timezone} />}
        {error && !bundle && (
          <div class="banner banner-action">
            <span>Couldn't load the forecast: {friendlyError(error)}</span>
            <button class="pill" onClick={() => setAttempt((n) => n + 1)} disabled={loading}>
              {loading ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        )}
        {!bundle && !error && <div class="loading">Loading forecast…</div>}
        {bundle && (
          <div class={stale ? 'stale' : ''}>
            {error && bundle.runsStatus !== 'pending' && (
              <div class="banner banner-action">
                <span>Couldn't refresh the forecast: {friendlyError(error)}</span>
                <button class="pill" onClick={() => setAttempt((n) => n + 1)} disabled={loading}>Retry</button>
              </div>
            )}
            {!error && !loading && Date.now() / 1000 - bundle.generatedAt > 40 * 60 && (
              <div class="banner banner-action">
                <span>Showing the forecast from {fmtAgo(bundle.generatedAt)}; the weather service was busy.</span>
                <button class="pill" onClick={() => setAttempt((n) => n + 1)} disabled={loading}>Refresh</button>
              </div>
            )}
            <RightNow bundle={bundle} units={units} />
            <SnowSummary bundle={bundle} units={units} />
            <Daily bundle={bundle} units={units} day={Math.min(day, bundle.daily.time.length - 1)} onDay={selectDay} tab={tab} onTab={setTab} />
            {loading && !error && !stale && bundle.runsStatus !== 'complete' && (
              <div class={`loading runs-loading${bundle.runs.length ? ' slim' : ''}`}>
                {!bundle.runs.length ? 'Loading model runs…' : bundle.runsStatus === 'pending' ? 'Updating model runs…' : 'Loading the rest of the model runs…'}
              </div>
            )}
            {bundle.runsStatus === 'pending' && error && (
              <div class="banner banner-action">
                <span>Couldn't load the model runs: {friendlyError(error)}</span>
                <button class="pill" onClick={() => setAttempt((n) => n + 1)} disabled={loading}>Retry</button>
              </div>
            )}
            {bundle.runsStatus === 'partial' && !loading && (
              <div class="banner banner-action">
                <span>Some model runs didn't load; the weather service is busy.</span>
                <button class="pill" onClick={() => setAttempt((n) => n + 1)}>Retry</button>
              </div>
            )}
            {bundle.runs.length > 0 && (
              <>
                <ForecastRange
                  bundle={bundle}
                  units={units}
                  model={model}
                  onModel={setModel}
                  days={rangeDays}
                  onDays={setRangeDays}
                  metric={metric}
                  onMetric={setMetric}
                  marker={markerHour}
                  onMarker={setMarker}
                />
                <PrecipTable bundle={bundle} units={units} model={model} onModel={setModel} days={tableDays} onDays={setTableDays} storm={storm} onStorm={setStorm} />
              </>
            )}
            <MoreInfo bundle={bundle} units={units} source={data!.source} lat={place?.lat ?? bundle.location.lat} lon={place?.lon ?? bundle.location.lon} />
          </div>
        )}
      </main>
    </>
  );
}
