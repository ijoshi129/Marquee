import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { MONTH_NAMES, fmtRuntime, fmtShowtime, localDate } from '../format';
import FilmInfoSheet from './FilmInfoSheet';
import SeatMapSheet from './SeatMapSheet';
import TheatrePicker from './TheatrePicker';

const THEATRE_KEY = 'marquee.nowPlaying.theatre';
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// A card has to stay on screen this long before its seat counts are fetched,
// so flicking through the list does not ask for every showing in the building.
const SETTLE_MS = 500;
const COUNTS_PER_CALL = 16;

function storedTheatre() {
  try {
    return localStorage.getItem(THEATRE_KEY);
  } catch {
    return null;
  }
}

function dateLabel(iso, today) {
  const [y, m, d] = iso.split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d));
  const diff = today ? Math.round((day - new Date(`${today}T00:00:00Z`)) / 86400000) : null;
  if (diff === 0) return { top: 'Today', bottom: `${MONTH_NAMES[m - 1]} ${d}` };
  if (diff === 1) return { top: 'Tomorrow', bottom: `${MONTH_NAMES[m - 1]} ${d}` };
  return { top: DAY_NAMES[day.getUTCDay()], bottom: `${MONTH_NAMES[m - 1]} ${d}` };
}

function seatsLabel(c) {
  if (!c) return null;
  if (c.on_sale === false) return 'Not on sale';
  if (c.available <= 0) return 'Full';
  return `${c.available} left`;
}

function FilmCard({ film, counts, watched, onNeedCounts, onPick, onOpenWatch, onInfo }) {
  const ref = useRef(null);
  // 'own' is the listing's poster, a string is the stand-in found after that
  // one failed to load, 'none' means there is nothing to show but initials.
  const [poster, setPoster] = useState('own');

  function posterBroke() {
    if (poster !== 'own') return setPoster('none');
    api
      .npPoster(film.title, film.year)
      .then((r) => setPoster(r.poster_url && r.poster_url !== film.poster_url ? r.poster_url : 'none'))
      .catch(() => setPoster('none'));
  }

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return undefined;
    let timer = null;
    const io = new IntersectionObserver(
      ([entry]) => {
        clearTimeout(timer);
        if (!entry.isIntersecting) return;
        timer = setTimeout(() => {
          onNeedCounts(film);
          io.disconnect();
        }, SETTLE_MS);
      },
      { threshold: 0.4 }
    );
    io.observe(el);
    return () => {
      clearTimeout(timer);
      io.disconnect();
    };
  }, [film, onNeedCounts]);

  // What the info sheet should show: the poster that actually loaded here.
  const shownFilm = {
    ...film,
    poster_url: poster === 'own' ? film.poster_url : poster === 'none' ? null : poster,
  };

  const meta = [film.rating, film.runtime ? fmtRuntime(film.runtime) : null, film.genres.slice(0, 2).join(', ')]
    .filter(Boolean)
    .join(' · ');

  return (
    <article className="np-film" ref={ref}>
      <div className="np-film-head">
        <button
          type="button"
          className="np-film-poster"
          onClick={() => onInfo(shownFilm)}
          aria-label={`About ${film.title}`}
        >
          {film.poster_url && poster !== 'none' ? (
            <img src={shownFilm.poster_url} alt="" loading="lazy" onError={posterBroke} />
          ) : (
            <div className="poster-blank">{film.title.slice(0, 2).toUpperCase()}</div>
          )}
        </button>
        <div className="np-film-info">
          <h3 className="np-film-title">
            <button type="button" className="np-film-open" onClick={() => onInfo(shownFilm)}>
              {film.title}
            </button>
          </h3>
          {meta && <div className="np-film-meta">{meta}</div>}
          {(film.booked || film.seen_watch_id) && (
            <div className="np-flags">
              {film.booked && (
                <button type="button" className="np-flag booked" onClick={() => onOpenWatch(film.booked.watch_id)}>
                  Booked{film.booked.showtime ? ` · ${fmtShowtime(film.booked.showtime)}` : ''}
                  {film.booked.seats?.length ? ` · ${film.booked.seats.join(', ')}` : ''}
                </button>
              )}
              {film.seen_watch_id && (
                <button type="button" className="np-flag seen" onClick={() => onOpenWatch(film.seen_watch_id)}>
                  Seen
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {film.formats.map((g) => (
        <div key={`${g.format}|${g.notes.join(',')}`} className="np-group">
          <div className="np-group-label">
            <span className={g.format === 'Standard' ? '' : 'is-premium'}>{g.format}</span>
            {g.notes.length > 0 && <span className="np-group-notes">{g.notes.join(' · ')}</span>}
          </div>
          <div className="np-times">
            {g.showtimes.map((s) => {
              const c = s.hash ? counts[s.hash] : null;
              const notYet = Boolean(c && c.on_sale === false);
              const full = !notYet && (s.sold_out || (c && c.available <= 0));
              const low = !full && c && c.total > 0 && c.available / c.total <= 0.15;
              return (
                <button
                  key={s.starts_at + (s.hash || '')}
                  type="button"
                  className={`np-time ${full ? 'is-full' : ''} ${low ? 'is-low' : ''} ${notYet ? 'is-notyet' : ''} ${s.hash && watched.has(s.hash) ? 'is-watched' : ''} ${isMine(film, s) ? 'is-mine' : ''}`}
                  disabled={!s.hash}
                  onClick={() => onPick(film, g, s)}
                >
                  <span className="np-time-clock">{s.label}</span>
                  <span className="np-time-seats">
                    {s.sold_out ? 'Sold out' : seatsLabel(c) || (s.reserved ? 'Seats' : 'Open seating')}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </article>
  );
}

// What is showing at one AMC theatre on one day, with a seat map behind every
// showtime. The home theatre opens first; the picker holds the rest.
// A booking's showtime is the theatre's clock labelled UTC; a listing's is the
// same clock with no zone. The first sixteen characters of each line up.
function isMine(film, s) {
  return Boolean(film.booked && film.booked.showtime && String(film.booked.showtime).slice(0, 16) === s.starts_at);
}

export default function NowPlayingView({ onOpenWatch, focus }) {
  const [theatres, setTheatres] = useState(null);
  const [theatreId, setTheatreId] = useState(storedTheatre);
  const [date, setDate] = useState(null);
  const [today, setToday] = useState(localDate);
  const [board, setBoard] = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState(null);
  const [format, setFormat] = useState('All');
  const [counts, setCounts] = useState({});
  const [picking, setPicking] = useState(false);
  const [seat, setSeat] = useState(null);
  const [about, setAbout] = useState(null);
  // Showings the owner asked to hear about when they fill up.
  const [watching, setWatching] = useState([]);
  const asked = useRef(new Set());

  useEffect(() => {
    api
      .npTheatres()
      .then(setTheatres)
      .catch((e) => setErr(e.message));
  }, []);

  useEffect(() => {
    api
      .npWatching()
      .then(setWatching)
      .catch(() => {});
  }, []);
  const watched = useMemo(() => new Set(watching.map((w) => w.hash)), [watching]);

  // Home first, then the diary's theatres by visits, then any others saved.
  const all = useMemo(() => {
    if (!theatres) return [];
    const out = [];
    for (const t of [theatres.home, ...(theatres.visited || []), ...theatres.saved]) {
      if (t && !out.some((o) => o.id === t.id)) out.push(t);
    }
    return out;
  }, [theatres]);
  const theatre = all.find((t) => t.id === theatreId) || (theatres && theatres.home) || all[0] || null;

  const chooseTheatre = useCallback((id) => {
    setTheatreId(id);
    setDate(null);
    setBoard(null);
    setFormat('All');
    try {
      localStorage.setItem(THEATRE_KEY, id);
    } catch {}
  }, []);

  // A notification asked for a particular theatre and day.
  useEffect(() => {
    if (!focus || !theatres) return;
    if (focus.theatre && all.some((t) => t.id === focus.theatre)) chooseTheatre(focus.theatre);
    if (focus.date && focus.date >= today) setDate(focus.date === today ? null : focus.date);
    // Only a new notification should move the board, not a later change to the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus && focus.key, Boolean(theatres)]);

  // The day is always named in the request. Left out, the showtimes source
  // answers for its own today, which turns over at midnight UTC: early evening
  // in the US, when it would hand back tomorrow's board as today's.
  useEffect(() => {
    const tick = () => setToday(localDate());
    const id = setInterval(tick, 60000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);

  // A new day: a date picked before it may now be in the past.
  useEffect(() => {
    setDate(null);
  }, [today]);

  const activeId = theatre ? theatre.id : null;
  const shownDate = date || today;
  useEffect(() => {
    if (!activeId) return undefined;
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .npShowtimes(activeId, shownDate)
      .then((b) => {
        if (!alive) return;
        setBoard(b);
      })
      .catch((e) => alive && setErr(e.message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [activeId, shownDate]);

  const needCounts = useCallback((film) => {
    const hashes = [];
    for (const g of film.formats) {
      for (const s of g.showtimes) {
        if (s.hash && !s.past && !s.sold_out && s.reserved && !asked.current.has(s.hash)) hashes.push(s.hash);
      }
    }
    for (let i = 0; i < hashes.length; i += COUNTS_PER_CALL) {
      const batch = hashes.slice(i, i + COUNTS_PER_CALL);
      batch.forEach((h) => asked.current.add(h));
      api
        .npSeatCounts(batch)
        .then((c) => setCounts((prev) => ({ ...prev, ...c })))
        .catch(() => batch.forEach((h) => asked.current.delete(h)));
    }
  }, []);

  const films = useMemo(() => {
    if (!board) return [];
    return board.films
      .map((f) => ({
        ...f,
        formats: f.formats
          .filter((g) => format === 'All' || g.format.startsWith(format))
          .map((g) => ({ ...g, showtimes: g.showtimes.filter((s) => !s.past) }))
          .filter((g) => g.showtimes.length),
      }))
      .filter((f) => f.formats.length);
  }, [board, format]);

  const formats = useMemo(() => {
    if (!board) return [];
    const found = new Set();
    for (const f of board.films) {
      for (const g of f.formats) {
        if (g.format !== 'Standard' && g.showtimes.some((s) => !s.past)) found.add(g.format.replace(/ 3D$/, ''));
      }
    }
    return [...found];
  }, [board]);

  const dates = useMemo(() => {
    if (!board) return [];
    const list = (board.dates || []).filter((d) => d >= today);
    if (!list.includes(today)) list.unshift(today);
    return list;
  }, [board, today]);

  async function saveTheatres(next, select) {
    const hadHome = Boolean(theatres && theatres.home);
    const saved = await api.setNpTheatres(next);
    setTheatres(saved);
    if (select) chooseTheatre(select);
    // Choosing a first theatre from the search is the whole errand, so show
    // its board. Marking one already listed as home leaves the list open.
    if (!hadHome && saved.home && select) setPicking(false);
    return saved;
  }

  const firstRun = Boolean(theatres) && !theatre;

  return (
    <section className="np-view">
      {firstRun && (
        <div className="empty">
          <div className="empty-glyph">✦</div>
          <div className="empty-headline">Pick a theatre.</div>
          <div className="empty-sub">
            Showtimes and open seats for your AMC. Once you have seen a film or two, the theatres in your diary show up
            here on their own.
          </div>
          <button type="button" className="np-cta" onClick={() => setPicking(true)}>
            Find a theatre
          </button>
        </div>
      )}

      {theatre && (
        <button type="button" className="np-theatre" onClick={() => setPicking(true)}>
          <span className="np-theatre-name">{theatre.name}</span>
          <span className="np-theatre-sub">
            {[theatre.city, theatre.state].filter(Boolean).join(', ')}
            {theatres.home && theatre.id === theatres.home.id ? ' · Home' : ''}
            <span className="np-theatre-chev" aria-hidden="true">
              Change
            </span>
          </span>
        </button>
      )}

      {all.length > 1 && (
        <div className="np-switch" role="tablist" aria-label="Your theatres">
          {all.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === activeId}
              className={`np-switch-chip ${t.id === activeId ? 'is-on' : ''}`}
              onClick={() => t.id !== activeId && chooseTheatre(t.id)}
            >
              {t.name.replace(/^AMC\s+/i, '')}
            </button>
          ))}
        </div>
      )}

      {dates.length > 0 && (
        <div className="np-dates">
          {dates.map((d) => {
            const l = dateLabel(d, today);
            return (
              <button
                key={d}
                type="button"
                className={`np-date-pill ${d === shownDate ? 'is-on' : ''}`}
                onClick={() => setDate(d === today ? null : d)}
              >
                <span className="np-date-top">{l.top}</span>
                <span className="np-date-bottom">{l.bottom}</span>
              </button>
            );
          })}
        </div>
      )}

      {formats.length > 0 && (
        <div className="np-formats">
          {['All', ...formats].map((f) => (
            <button
              key={f}
              type="button"
              className={`np-format ${format === f ? 'is-on' : ''}`}
              onClick={() => setFormat(f)}
            >
              {f}
            </button>
          ))}
        </div>
      )}

      {err && <div className="error-banner">{err}</div>}

      {!board && loading && (
        <div className="empty">
          <div className="empty-glyph">◌</div>
          <div className="empty-headline">Lights up…</div>
        </div>
      )}

      {board && films.length === 0 && !err && (
        <div className="empty">
          <div className="empty-glyph">◌</div>
          <div className="empty-headline">
            {format !== 'All' ? `No ${format} showings left.` : shownDate === today ? 'Nothing left today.' : 'Nothing showing.'}
          </div>
          <div className="empty-sub">Try another day.</div>
        </div>
      )}

      <div className={`np-films ${loading ? 'is-loading' : ''}`}>
        {films.map((f) => (
          <FilmCard
            key={`${activeId}:${shownDate}:${f.id}`}
            film={f}
            counts={counts}
            onNeedCounts={needCounts}
            watched={watched}
            onPick={(film, group, showtime) => setSeat({ film, group, showtime })}
            onInfo={setAbout}
            onOpenWatch={onOpenWatch}
          />
        ))}
      </div>

      {about && <FilmInfoSheet film={about} date={shownDate} theatre={activeId} onClose={() => setAbout(null)} />}

      {seat && (
        <SeatMapSheet
          film={seat.film}
          group={seat.group}
          showtime={seat.showtime}
          theatre={theatre}
          mine={isMine(seat.film, seat.showtime) ? seat.film.booked : null}
          watching={watched.has(seat.showtime.hash)}
          onWatch={(on) =>
            (on
              ? api.npWatch({
                  hash: seat.showtime.hash,
                  title: seat.film.title,
                  starts_at: seat.showtime.starts_at,
                  label: seat.showtime.label,
                  format: seat.group.format,
                  theatre_id: theatre.id,
                  theatre_name: theatre.name,
                })
              : api.npUnwatch(seat.showtime.hash)
            ).then(setWatching)
          }
          onCounts={(c) => setCounts((prev) => ({ ...prev, [seat.showtime.hash]: c }))}
          onClose={() => setSeat(null)}
        />
      )}

      {picking && (
        <TheatrePicker
          theatres={theatres}
          current={activeId}
          onClose={() => setPicking(false)}
          onSave={saveTheatres}
          onSelect={(id) => {
            chooseTheatre(id);
            setPicking(false);
          }}
        />
      )}
    </section>
  );
}
