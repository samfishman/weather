import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '../icons';
import { flagEmoji, placeTitle, type Place } from '../location';
import { usePlaceSearch } from '../usePlaceSearch';
import type { Units } from '../format';

interface Props {
  onPick: (p: Place) => void;
  onMyLocation: () => void;
  onMap: () => void;
  isMine: boolean;
  favorites: Place[];
  units: Units;
  onUnits: (u: Units) => void;
}

export function TopBar({ onPick, onMyLocation, onMap, isMine, favorites, units, onUnits }: Props) {
  const { query, setQuery, found, close, pick: pickResult, submit } = usePlaceSearch(onPick);
  const results = found?.list;
  const [active, setActive] = useState(0);
  const [favOpen, setFavOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => setActive(0), [found]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) {
        close();
        setFavOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter') submit(active);
    else if (e.key === 'Escape') close();
    else if (results?.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setActive((a) => Math.max(0, Math.min(results.length - 1, a + (e.key === 'ArrowDown' ? 1 : -1))));
    }
  };

  return (
    <header class="topbar">
      <div class="topbar-inner" ref={wrap}>
        <a class="brand" href="/" onClick={(e) => { e.preventDefault(); onMyLocation(); }}>
          <img src="/favicon.svg" alt="" />
          <span>ISOBAR</span>
        </a>
        <button class={`navbtn${isMine ? ' active' : ''}`} onClick={onMyLocation} title="Forecast for my location">
          <Icon name="locate" size={18} />
          <span>Locate</span>
        </button>
        <button class="navbtn" onClick={onMap} title="Choose a point on the map">
          <Icon name="map" size={18} />
          <span>Map</span>
        </button>
        <div class="favwrap">
          <button class={`navbtn${favOpen ? ' active' : ''}`} onClick={() => setFavOpen(!favOpen)} title="Saved locations">
            <Icon name="star" size={18} />
            <span>Saved</span>
          </button>
          {favOpen && (
            <div class="menu">
              {favorites.length === 0 && <div class="menu-empty">Star a location to keep it here.</div>}
              {favorites.map((f) => (
                <button class="menu-item" key={`${f.lat},${f.lon}`} onClick={() => { setFavOpen(false); onPick(f); }}>
                  <span class="flag">{flagEmoji(f.countryCode)}</span>
                  <span class="title">{placeTitle(f)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div class="search">
          <Icon name="search" size={17} />
          <input
            type="search"
            placeholder="Search places"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            onKeyDown={onKey}
            aria-label="Search for a location"
          />
          {found && (
            <div class="menu" role="listbox">
              {!results?.length && <div class="menu-empty">{results ? 'No places found. Try the map, or coordinates like 39.64, -106.37.' : "Couldn't search just now. Try again in a moment."}</div>}
              {results?.map((r, i) => (
                <button class={`menu-item${i === active ? ' active' : ''}`} key={`${r.lat},${r.lon},${i}`} onMouseEnter={() => setActive(i)} onClick={() => pickResult(r)}>
                  <span class="flag">{flagEmoji(r.countryCode) || '📍'}</span>
                  <span>
                    <div class="title">{placeTitle(r)}</div>
                    <div class="detail">{r.detail}</div>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        <button class="unitbtn" onClick={() => onUnits(units === 'imperial' ? 'metric' : 'imperial')} title="Switch units">
          {units === 'imperial' ? '°F' : '°C'}
        </button>
      </div>
    </header>
  );
}
