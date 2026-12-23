import { describe, expect, it } from 'vitest';
import { UpstreamError, buildBundle, dailyFromHourly, isTransient, limitConcurrency, publishedMeta, runComplete, withRuns } from '../src/shared/bundle';

describe('limitConcurrency', () => {
  it('never runs more than the limit at once and runs everything', async () => {
    let active = 0;
    let peak = 0;
    const slow = async (url: string) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return url;
    };
    const limited = limitConcurrency(slow, 4);
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => limited(String(i))));
    expect(peak).toBe(4);
    expect(out).toHaveLength(20);
  });

  it('frees the slot when a request fails', async () => {
    const limited = limitConcurrency(async (url) => {
      if (url === 'bad') throw new Error('boom');
      return url;
    }, 1);
    await expect(limited('bad')).rejects.toThrow('boom');
    await expect(limited('good')).resolves.toBe('good');
  });
});

describe('isTransient', () => {
  it('retries concurrency rejections, server errors and network errors only', () => {
    expect(isTransient(new UpstreamError(429, 'Too many concurrent requests'))).toBe(true);
    expect(isTransient(new UpstreamError(429, 'Minutely API request limit exceeded'))).toBe(false);
    expect(isTransient(new UpstreamError(400, 'The requested model run is not available'))).toBe(false);
    expect(isTransient(new UpstreamError(502, 'Bad gateway'))).toBe(true);
    expect(isTransient(new TypeError('Failed to fetch'))).toBe(true);
  });
});

describe('buildBundle without the model runs', () => {
  const start = 1_800_000_000;
  const hours = Array.from({ length: 24 * 16 }, (_, i) => i);
  const series = (v: number) => hours.map(() => v);
  const best = {
    timezone: 'UTC',
    timezone_abbreviation: 'UTC',
    utc_offset_seconds: 0,
    latitude: 40,
    longitude: -111,
    elevation: 2000,
    current: { time: start, temperature_2m: 1, apparent_temperature: 1, weather_code: 0, wind_speed_10m: 1, wind_direction_10m: 1, wind_gusts_10m: 1, is_day: 1 },
    hourly: {
      time: hours.map((i) => start + i * 3600),
      temperature_2m: series(1),
      apparent_temperature: series(1),
      precipitation_probability: series(0),
      precipitation: series(0),
      weather_code: series(0),
      wind_speed_10m: series(1),
      wind_direction_10m: series(1),
      wind_gusts_10m: series(1),
      cloud_cover: series(0),
      relative_humidity_2m: series(50),
      is_day: series(1),
      surface_pressure: series(800),
    },
    daily: { sunrise: [], sunset: [] },
  };
  const isRun = (url: string) => url.startsWith('https://single-runs-api.');
  const answer = (url: string) => {
    if (url.includes('/static/meta.json')) return { last_run_initialisation_time: start - 21600, update_interval_seconds: 21600 };
    if (url.includes('ensemble')) return { hourly: { time: best.hourly.time } };
    return best;
  };

  it('never touches the Single Runs API in main-only mode', async () => {
    const urls: string[] = [];
    const bundle = await buildBundle(40, -111, {
      elevation: 2000,
      mainOnly: true,
      fetchJson: async (url) => {
        urls.push(url);
        return answer(url);
      },
    });
    expect(urls.filter(isRun)).toEqual([]);
    expect(bundle.runsStatus).toBe('pending');
    expect(bundle.runs).toEqual([]);
    expect(bundle.blend.temp).toEqual(bundle.hourly.temp);
  });

  it('returns the main forecast when the runs are rejected', async () => {
    const bundle = await buildBundle(40, -111, {
      elevation: 2000,
      fetchJson: async (url) => {
        if (isRun(url)) throw new UpstreamError(429, 'Minutely API request limit exceeded');
        return answer(url);
      },
    });
    expect(bundle.runsStatus).toBe('partial');
    expect(bundle.hourly.temp[0]).toBe(1);
    expect(bundle.warnings.join(' ')).toContain('limit exceeded');
  });

  it('answers at the deadline with the runs it has, and hands over the rest', async () => {
    let rest: Promise<unknown> | undefined;
    const newest = Math.floor((start - 21600) / 21600) * 21600;
    const slow = new Date(newest * 1000).toISOString().slice(0, 13);
    const runHourly = { ...best.hourly, temperature_2m: series(2) };
    const answered: string[] = [];
    const bundle = await buildBundle(48, 7, {
      elevation: 2000,
      deadlineMs: 100,
      onBackground: (p) => (rest = p),
      fetchJson: async (url) => {
        if (!isRun(url)) return answer(url);
        const late = decodeURIComponent(url).includes(`run=${slow}`);
        await new Promise((r) => setTimeout(r, late ? 400 : 5));
        answered.push(late ? 'late' : 'quick');
        // One response for several models carries each one's name in its keys.
        const models = decodeURIComponent(url.match(/models=([^&]+)/)![1]).split(',');
        if (models.length === 1) return { hourly: runHourly };
        return { hourly: Object.fromEntries([['time', runHourly.time], ...models.flatMap((m) => Object.entries(runHourly).filter(([k]) => k !== 'time').map(([k, v]) => [`${k}_${m}`, v]))]) };
      },
    });
    expect(bundle.runsStatus).toBe('partial');
    expect(bundle.runs.length).toBeGreaterThan(0);
    expect(bundle.runs.some((r) => r.init === newest)).toBe(false);
    expect(answered).not.toContain('late');
    await rest;
    expect(answered).toContain('late');
  });

  it('carries over the runs of an earlier bundle only for the same day', async () => {
    const main = await buildBundle(40, -111, { elevation: 2000, mainOnly: true, fetchJson: async (url) => answer(url) });
    const run = { model: 'gfs', init: start, age: 0, ...main.blend } as const;
    const earlier = { ...main, runs: [run], models: ['gfs' as const], runsStatus: 'complete' as const };
    expect(withRuns(main, earlier).runs).toHaveLength(1);
    expect(withRuns(main, earlier).runsStatus).toBe('pending');
    expect(withRuns(main, { ...earlier, grid: { ...earlier.grid, start: start - 86400 } }).runs).toHaveLength(0);
  });

  it('still fails when the main forecast does', async () => {
    await expect(
      buildBundle(40, -111, {
        elevation: 2000,
        fetchJson: async (url) => {
          if (url.includes('/forecast') && !isRun(url)) throw new UpstreamError(429, 'Minutely API request limit exceeded');
          return answer(url);
        },
      }),
    ).rejects.toThrow('limit exceeded');
  });
});

describe('runComplete', () => {
  const series = (n: number, upTo: number) => Array.from({ length: n }, (_, i) => (i <= upTo ? 1 : null));
  it('rejects a run whose surface pressure and upper levels are still being published', () => {
    // GFS 12Z at Alta, an hour and a half after the run: 2 m fields out to 16 days, surface pressure to 48 h.
    const partial = { hourly: { time: series(384, 383), temperature_2m: series(384, 383), surface_pressure: series(384, 48), temperature_700hPa: series(384, 48) } };
    expect(runComplete(partial)).toBe(false);
  });
  it('accepts a full run, ignoring variables the model never has', () => {
    const full = { hourly: { time: series(384, 383), temperature_2m: series(384, 383), surface_pressure: series(384, 383), temperature_700hPa: series(384, 383), temperature_750hPa: series(384, -1) } };
    expect(runComplete(full)).toBe(true);
  });
  it('rejects a run with no upper levels at all, as GFS is outside the US until they come out', () => {
    const h = { time: series(384, 383), temperature_2m: series(384, 383), surface_pressure: series(384, -1), temperature_850hPa: series(384, -1), temperature_700hPa: series(384, -1) };
    expect(runComplete({ hourly: h })).toBe(false);
    expect(runComplete({ hourly: { ...h, surface_pressure: series(384, 383), temperature_700hPa: series(384, 383) } })).toBe(true);
  });
  it('checks each model of a combined request on its own range', () => {
    const h = {
      time: series(384, 383),
      temperature_2m_gfs_seamless: series(384, 383),
      surface_pressure_gfs_seamless: series(384, 383),
      temperature_2m_ncep_nbm_conus: series(384, 264),
      snowfall_height_ncep_nbm_conus: series(384, 264),
    };
    expect(runComplete({ hourly: h })).toBe(true);
    expect(runComplete({ hourly: { ...h, snowfall_height_ncep_nbm_conus: series(384, 100) } })).toBe(false);
    expect(runComplete({ hourly: { ...h, temperature_2m_ncep_nbm_conus: series(384, -1) } })).toBe(false);
  });
});

describe('publishedMeta', () => {
  const at = (h: number) => ({ last_run_initialisation_time: 1_800_000_000 + h * 3600 });
  it('uses the newest run whose upper levels are out too', () => {
    expect(publishedMeta(at(12), at(6))).toEqual(at(6));
    expect(publishedMeta(at(12), at(12))).toEqual(at(12));
  });
  it('ignores upper levels that are missing or have stalled', () => {
    expect(publishedMeta(at(24), at(6))).toEqual(at(24));
    expect(publishedMeta(at(12), null)).toEqual(at(12));
    expect(publishedMeta(null, at(12))).toBeNull();
  });
});

describe('dailyFromHourly', () => {
  const daysFrom = (startIso: string, hours: number, tz: string) => {
    const start = Date.parse(startIso) / 1000;
    const time = Array.from({ length: hours }, (_, i) => start + i * 3600);
    const flat = time.map(() => 1);
    const h = { time, temperature_2m: time.map((_, i) => i), weather_code: flat, precipitation_probability: flat, precipitation: flat };
    return dailyFromHourly(h, {}, tz);
  };
  it('keeps every day when clocks go forward at midnight, so that day has no midnight hour', () => {
    // Santiago, 5 September 2027: midnight becomes 1am.
    const d = daysFrom('2027-09-03T04:00:00Z', 24 * 4 - 1, 'America/Santiago');
    expect(d.time).toHaveLength(4);
    expect(d.precip).toEqual([24, 24, 23, 24]);
  });
  it('splits a 23-hour day in the US at the right hours', () => {
    const d = daysFrom('2027-03-13T07:00:00Z', 24 * 3 - 1, 'America/Denver');
    expect(d.precip).toEqual([24, 23, 24]);
  });
});
