import { describe, expect, it } from 'vitest';
import { respell } from '../src/client/location';

describe('respell', () => {
  it('writes names the way the geocoder knows them', () => {
    expect(respell('Mt Hood')).toBe('Mount Hood');
    expect(respell('mt. baker')).toBe('Mount baker');
    expect(respell('St Moritz')).toBe('St. Moritz');
    expect(respell('Ft Collins')).toBe('Fort Collins');
  });
  it('puts a comma before a state or province', () => {
    expect(respell('Alta UT')).toBe('Alta, UT');
    expect(respell('Mt Hood Oregon')).toBe('Mount Hood, Oregon');
    expect(respell('Whistler British Columbia')).toBe('Whistler, British Columbia');
  });
  it('leaves other searches alone', () => {
    expect(respell('Zermatt')).toBeNull();
    expect(respell('St. Moritz')).toBeNull();
    expect(respell('Alta, UT')).toBeNull();
    // A state on its own is a search for the state.
    expect(respell('Utah')).toBeNull();
  });
});
