// Prop Desk data updater.
// Pulls player-prop odds (The Odds API) and player stats + injuries (BALLDONTLIE),
// works out a fair price and an edge for every prop, and writes docs/data/board.json.
// Run: ODDS_API_KEY=... BDL_API_KEY=... node scripts/update.mjs
import fs from "node:fs";
import path from "node:path";

const ODDS_KEY = process.env.ODDS_API_KEY;
const BDL_KEY = process.env.BDL_API_KEY;
const ODDS_BASE = process.env.ODDS_BASE || "https://api.the-odds-api.com";
const BDL_BASE = process.env.BDL_BASE || "https://api.balldontlie.io";
const RESERVE = +(process.env.CREDIT_RESERVE || 1500); // stop pulling odds below this many credits
const LEAGUES_ON = (process.env.LEAGUES || "NFL,NBA").split(",").map(s => s.trim());
const BDL_DELAY = +(process.env.BDL_DELAY_MS ?? 1100); // ALL-STAR plan allows 60 requests a minute
const OUT = path.resolve("docs/data/board.json");
const HIST = path.resolve("docs/data/history.json");
// Offshore books: shown in the odds table, never picked as the best price.
const OFFSHORE = new Set((process.env.EXCLUDE_BOOKS || "bovada,betonlineag,mybookieag,lowvig,betus").split(","));
// Up to 10 named books cost the same credits as one region. DFS sites are shown but never used for the fair price or picked as "best".
const BOOKMAKERS = process.env.BOOKMAKERS ?? "draftkings,fanduel,betmgm,williamhill_us,betrivers,fanatics,bovada,betonlineag,prizepicks,underdog";
const DFS = new Set(["prizepicks", "underdog", "pick6", "betr_us_dfs", "dabble_au"]);
const MODEL_WEIGHT = 0.15, MODEL_CAP = 0.03; // recent games move the market view by at most 3 points

if (!ODDS_KEY || !BDL_KEY) { console.error("Missing ODDS_API_KEY or BDL_API_KEY"); process.exit(1); }

const LEAGUES = {
  NFL: {
    sport: "americanfootball_nfl", windowH: 96, bdl: "/nfl/v1", statsPath: "/nfl/v1/stats",
    activePath: "/nfl/v1/players/active", injPath: "/nfl/v1/player_injuries",
    season: d => (d.getUTCMonth() >= 7 ? d.getUTCFullYear() : d.getUTCFullYear() - 1),
    markets: {
      player_pass_yds: ["Passing yards", s => s.passing_yards, l => Math.max(0.27 * l, 50)],
      player_pass_tds: ["Passing TDs", s => s.passing_touchdowns],
      player_rush_yds: ["Rushing yards", s => s.rushing_yards, l => Math.max(0.55 * l, 12)],
      player_rush_attempts: ["Rush attempts", s => s.rushing_attempts],
      player_receptions: ["Receptions", s => s.receptions],
      player_reception_yds: ["Receiving yards", s => s.receiving_yards, l => Math.max(0.55 * l, 12)],
      player_rush_reception_yds: ["Rush + rec yards", s => (s.rushing_yards ?? 0) + (s.receiving_yards ?? 0), l => Math.max(0.5 * l, 15)],
    },
    played: s => true,
    // A teammate counts as "key" if his recent average reaches one of these.
    key: s => (s.passing_yards ?? 0) >= 150 || (s.rushing_yards ?? 0) >= 45 || (s.receiving_yards ?? 0) >= 45,
    recentDays: 16,
  },
  NBA: {
    sport: "basketball_nba", windowH: 30, statsPath: "/v1/stats",
    activePath: "/v1/players/active", injPath: "/v1/player_injuries",
    season: d => (d.getUTCMonth() >= 8 ? d.getUTCFullYear() : d.getUTCFullYear() - 1),
    markets: {
      player_points: ["Points", s => s.pts],
      player_rebounds: ["Rebounds", s => s.reb],
      player_assists: ["Assists", s => s.ast],
      player_threes: ["3-pointers made", s => s.fg3m],
      player_points_rebounds_assists: ["Pts + reb + ast", s => (s.pts ?? 0) + (s.reb ?? 0) + (s.ast ?? 0)],
    },
    played: s => parseInt(String(s.min || "0"), 10) > 0,
    key: s => (s.pts ?? 0) >= 15,
    recentDays: 10,
  },
};

// ---------- helpers ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dec = o => (o > 0 ? 1 + o / 100 : 1 + 100 / -o);
const imp = o => 1 / dec(o);
const Phi = z => { const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; };
const invPhi = p => { // Acklam's approximation
  p = Math.min(0.999, Math.max(0.001, p));
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924],
    b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857],
    c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878],
    d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742], pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
};
const iso = d => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const norm = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/[.'’-]/g, "").replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "").replace(/\s+/g, " ").trim();
const slug = s => norm(s).replace(/ /g, "-");
const r3 = x => Math.round(x * 1000) / 1000;
let credits = null;
const warnings = [];

async function oddsGet(p, params) {
  const u = new URL(ODDS_BASE + p);
  for (const [k, v] of Object.entries({ ...params, apiKey: ODDS_KEY })) u.searchParams.set(k, v);
  const res = await fetch(u);
  const rem = res.headers.get("x-requests-remaining");
  if (rem != null) credits = +rem;
  if (!res.ok) throw new Error(`Odds API ${res.status} on ${p}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function bdlGet(p, params = {}) {
  const u = new URL(BDL_BASE + p);
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) v.forEach(x => u.searchParams.append(k, x)); else if (v != null) u.searchParams.set(k, v);
  }
  for (let tries = 0; tries < 4; tries++) {
    await sleep(BDL_DELAY);
    const res = await fetch(u, { headers: { Authorization: BDL_KEY } });
    if (res.status === 429) { await sleep(30000); continue; }
    if (!res.ok) throw new Error(`BALLDONTLIE ${res.status} on ${p}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }
  throw new Error(`BALLDONTLIE rate limit on ${p}`);
}

async function bdlAll(p, params = {}, maxPages = 60) {
  const out = []; let cursor;
  for (let i = 0; i < maxPages; i++) {
    const j = await bdlGet(p, { ...params, per_page: 100, cursor });
    out.push(...(j.data || []));
    cursor = j.meta?.next_cursor;
    if (cursor == null) break;
  }
  return out;
}

// ---------- odds ----------
async function pullOdds(L, lg) {
  const now = new Date();
  const events = await oddsGet(`/v4/sports/${L.sport}/events`, {
    commenceTimeFrom: iso(now), commenceTimeTo: iso(new Date(+now + L.windowH * 3600e3)),
  });
  const props = new Map(), games = [];
  for (const ev of events) {
    if (credits != null && credits < RESERVE) { warnings.push(`${lg}: stopped pulling odds to keep ${RESERVE} credits in reserve.`); break; }
    let data;
    try {
      const q = { markets: Object.keys(L.markets).join(","), oddsFormat: "american" };
      try { data = await oddsGet(`/v4/sports/${L.sport}/events/${ev.id}/odds`, BOOKMAKERS ? { ...q, bookmakers: BOOKMAKERS } : { ...q, regions: "us" }); }
      catch (e) {
        if (!BOOKMAKERS || !/ 4(22|00) /.test(e.message)) throw e;
        warnings.push(`${lg}: book list refused, fell back to US region (no PrizePicks lines).`);
        data = await oddsGet(`/v4/sports/${L.sport}/events/${ev.id}/odds`, { ...q, regions: "us" });
      }
    } catch (e) { warnings.push(`${lg}: ${e.message}`); continue; }
    games.push({ id: ev.id, home: ev.home_team, away: ev.away_team, start: ev.commence_time });
    for (const bk of data.bookmakers || []) {
      for (const m of bk.markets || []) {
        if (!L.markets[m.key]) continue;
        const byPlayer = {};
        for (const o of m.outcomes || []) {
          if (!o.description || o.point == null) continue;
          const k = o.description + "|" + o.point;
          (byPlayer[k] ||= { player: o.description, point: o.point })[o.name === "Over" ? "over" : "under"] = o.price;
        }
        for (const b of Object.values(byPlayer)) {
          if (b.over == null || b.under == null) continue;
          const id = `${lg}-${ev.id}-${m.key}-${slug(b.player)}`;
          if (!props.has(id)) props.set(id, { id, league: lg, eventId: ev.id, marketKey: m.key, market: L.markets[m.key][0], player: b.player, home: ev.home_team, away: ev.away_team, start: ev.commence_time, books: [] });
          const p = props.get(id);
          if (!p.books.some(x => x.book === bk.key && x.point === b.point))
            p.books.push({ dfs: DFS.has(bk.key), book: bk.key, title: bk.title, point: b.point, over: b.over, under: b.under, updated: m.last_update });
        }
      }
    }
  }
  return { games, props: [...props.values()] };
}

// ---------- stats + injuries ----------
async function pullPlayers(L, lg, names) {
  const active = await bdlAll(L.activePath);
  const byName = new Map(), byLast = new Map(), teams = {}, teamById = {};
  for (const p of active) {
    const full = norm(p.first_name + " " + p.last_name);
    byName.set(full, p);
    const key = norm(p.last_name) + "|" + norm(p.first_name)[0];
    byLast.set(key, byLast.has(key) ? null : p); // null = ambiguous
    if (p.team?.full_name) teams[p.team.full_name] = p.team.abbreviation;
    if (p.team?.id) teamById[p.team.id] = p.team.abbreviation;
  }
  const match = {};
  for (const n of names) {
    const nn = norm(n), parts = nn.split(" ");
    match[n] = byName.get(nn) || byLast.get(parts.slice(1).join(" ") + "|" + (parts[0] || "")[0]) || null;
  }
  const ids = [...new Set(Object.values(match).filter(Boolean).map(p => p.id))];
  const games = {};
  const season = L.season(new Date());
  for (let i = 0; i < ids.length; i += 25) {
    const rows = await bdlAll(L.statsPath, { "player_ids[]": ids.slice(i, i + 25), "seasons[]": [season] }, 15);
    for (const s of rows) {
      const pid = s.player?.id; if (!pid || !L.played(s)) continue;
      (games[pid] ||= []).push(s);
    }
  }
  for (const pid in games) games[pid].sort((a, b) => String(a.game?.date).localeCompare(String(b.game?.date)));
  let inj = [];
  try { inj = await bdlAll(L.injPath, {}, 20); } catch (e) { warnings.push(`${lg} injuries: ${e.message}`); }
  const injuries = {};
  for (const x of inj) if (x.player?.id) injuries[x.player.id] = { status: x.status, note: x.comment || x.description || "", ret: x.return_date || null };

  // Key teammates who are out now but were playing recently: their absence isn't in the recent numbers yet.
  const keyOut = {};
  try {
    const outs = inj.filter(x => x.player?.id && /^(out|doubtful|ir|injured reserve|suspended)/i.test(x.status || ""));
    const outIds = outs.map(x => x.player.id);
    const outGames = {};
    for (let i = 0; i < outIds.length; i += 25) {
      const rows = await bdlAll(L.statsPath, { "player_ids[]": outIds.slice(i, i + 25), "seasons[]": [season] }, 15);
      for (const s of rows) if (s.player?.id && L.played(s)) (outGames[s.player.id] ||= []).push(s);
    }
    const cutoff = Date.now() - L.recentDays * 864e5;
    for (const x of outs) {
      const g = (outGames[x.player.id] || []).sort((a, b) => String(a.game?.date).localeCompare(String(b.game?.date))).slice(-6);
      if (g.length < 2 || new Date(g[g.length - 1].game?.date) < cutoff) continue; // long absence: already in the numbers
      const avg = {};
      for (const s of g) for (const [k, v] of Object.entries(s)) if (typeof v === "number") avg[k] = (avg[k] || 0) + v / g.length;
      if (!L.key(avg)) continue;
      const team = x.player.team?.abbreviation || teamById[x.player.team_id] || g[g.length - 1].team?.abbreviation;
      if (team) (keyOut[team] ||= []).push(`${x.player.first_name} ${x.player.last_name}`);
    }
  } catch (e) { warnings.push(`${lg} key-teammate check: ${e.message}`); }
  return { match, games, injuries, teams, keyOut };
}

// ---------- pricing ----------
function price(p, L, info) {
  const counts = {};
  const sb = p.books.filter(b => !b.dfs);
  if (!sb.length) return null; // DFS-only prop: no sportsbook price to judge it by
  sb.forEach(b => (counts[b.point] = (counts[b.point] || 0) + 1));
  const line = +Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  const main = sb.filter(b => b.point === line);
  const fair = main.reduce((a, b) => a + imp(b.over) / (imp(b.over) + imp(b.under)), 0) / main.length;

  const bp = info.match[p.player];
  const inj = bp ? info.injuries[bp.id] : null;
  if (inj && /^(out|ir|injured reserve|suspended|doubtful|pup|nfi)/i.test(inj.status)) return null;
  const tagged = inj && /(questionable|day.to.day|game.time|probable)/i.test(inj.status) ? inj : null;

  const statFn = L.markets[p.marketKey][1];
  const recent = bp ? (info.games[bp.id] || []).slice(-8) : [];
  const vals = recent.map(s => statFn(s)).filter(v => typeof v === "number");
  let model = null, mean = null, sd = null;
  if (vals.length >= 3) {
    const w = vals.map((_, i) => 1 + i * 0.15), ws = w.reduce((a, b) => a + b);
    mean = vals.reduce((a, v, i) => a + v * w[i], 0) / ws;
    if (tagged && !/probable/i.test(tagged.status)) mean *= 0.94;
    const m = vals.reduce((a, b) => a + b) / vals.length;
    const sdv = Math.sqrt(vals.reduce((a, v) => a + (v - m) ** 2, 0) / (vals.length - 1));
    const fl = L.markets[p.marketKey][2];
    sd = fl ? Math.max(sdv * 1.25, fl(line)) : Math.max(sdv * 1.25, Math.sqrt(Math.max(mean, 0.5)) * 1.2, 0.3 * Math.max(mean, line));
    model = 1 - Phi((line - mean) / sd);
  }
  const team0 = bp?.team?.abbreviation || "";
  const outMates = (info.keyOut?.[team0] || []).filter(n => norm(n) !== norm(p.player));
  let shift = model == null ? 0 : Math.max(-MODEL_CAP, Math.min(MODEL_CAP, MODEL_WEIGHT * (model - fair)));
  if (outMates.length && shift < 0) shift = 0; // recent games were played with that teammate; don't lean under
  const prob = fair + shift;
  // Chance at a DFS site's line, if it differs: normal curve centred so the main line gives `prob`.
  // Game-to-game spread: per-market floor for yardage (wide), otherwise counting-stat rule.
  const floorFn = L.markets[p.marketKey][2];
  const sdUse = Math.max(sd || 0, floorFn ? floorFn(line) : (line < 15 ? Math.sqrt(Math.max(line, 0.5)) * 1.2 : 0.3 * line));
  const mu = line + sdUse * invPhi(prob);
  const dfs = p.books.filter(b => b.dfs).reduce((o, b) => {
    const k = b.book === "prizepicks" ? "pp" : b.book === "underdog" ? "ud" : b.book;
    if (o[k]) return o;
    if (Number.isInteger(b.point)) { // whole-number line: exactly that number is a tie, not a win
      const over = 1 - Phi((b.point + 0.5 - mu) / sdUse), under = Phi((b.point - 0.5 - mu) / sdUse);
      o[k] = { line: b.point, over: r3(over), under: r3(under), tie: r3(Math.max(0, 1 - over - under)) };
    } else o[k] = { line: b.point, over: r3(1 - Phi((b.point - mu) / sdUse)) };
    return o;
  }, {});

  let bo = null, bu = null;
  const legal = main.filter(b => !OFFSHORE.has(b.book));
  if (!legal.length) return null;
  for (const b of legal) {
    const eo = prob * dec(b.over) - 1, eu = (1 - prob) * dec(b.under) - 1;
    if (!bo || eo > bo.ev) bo = { book: b.title, odds: b.over, ev: eo };
    if (!bu || eu > bu.ev) bu = { book: b.title, odds: b.under, ev: eu };
  }
  const side = bo.ev >= bu.ev ? "Over" : "Under", best = side === "Over" ? bo : bu;
  const team = bp?.team?.abbreviation || "";
  const homeAb = info.teams[p.home] || p.home, awayAb = info.teams[p.away] || p.away;
  return {
    id: p.id, league: p.league, player: p.player, pos: bp?.position_abbreviation || bp?.position || "",
    team, opp: team ? (team === homeAb ? awayAb : homeAb) : "", game: `${awayAb} @ ${homeAb}`, start: p.start,
    market: p.market, marketKey: p.marketKey, line,
    last: vals.slice(-8), lastDates: recent.slice(-8).map(s => String(s.game?.date || "").slice(0, 10)),
    mean: mean == null ? null : r3(mean), fair: r3(fair), model: model == null ? null : r3(model), prob: r3(prob),
    injury: tagged ? { status: tagged.status, note: String(tagged.note).slice(0, 160) } : null,
    side, bestBook: best.book, bestOdds: best.odds, ev: r3(best.ev),
    over: { book: bo.book, odds: bo.odds, ev: r3(bo.ev) }, under: { book: bu.book, odds: bu.odds, ev: r3(bu.ev) },
    books: p.books.map(b => ({ book: b.title, point: b.point, over: b.over, under: b.under, dfs: b.dfs || undefined })),
    dfs: Object.keys(dfs).length ? dfs : undefined,
    matched: !!bp, bdlId: bp?.id ?? null,
    teammatesOut: outMates.length ? outMates : undefined,
  };
}

// ---------- main ----------
let prev = { leagues: {} };
try { prev = JSON.parse(fs.readFileSync(OUT, "utf8")); } catch {}
const board = { updatedAt: new Date().toISOString(), credits: null, leagues: {}, warnings };

for (const lg of Object.keys(LEAGUES)) {
  const L = LEAGUES[lg];
  if (!LEAGUES_ON.includes(lg)) { if (prev.leagues?.[lg]) board.leagues[lg] = prev.leagues[lg]; continue; }
  try {
    const { games, props } = await pullOdds(L, lg);
    console.log(`${lg}: ${games.length} games, ${props.length} props, credits left ${credits}`);
    let info = { match: {}, games: {}, injuries: {}, teams: {}, keyOut: {} };
    if (props.length) {
      try { info = await pullPlayers(L, lg, [...new Set(props.map(p => p.player))]); }
      catch (e) { warnings.push(`${lg} stats unavailable (${e.message}); using sportsbook prices only, no injury tags.`); }
    }
    const priced = props.map(p => price(p, L, info)).filter(Boolean);
    const unmatched = priced.filter(p => !p.matched).length;
    if (unmatched) warnings.push(`${lg}: ${unmatched} props had no stats match; they use market prices only.`);
    board.leagues[lg] = { updatedAt: board.updatedAt, keyOut: info.keyOut, games: games.map(g => ({ ...g, label: `${info.teams[g.away] || g.away} @ ${info.teams[g.home] || g.home}` })), props: priced };
  } catch (e) {
    console.error(e);
    warnings.push(`${lg} update failed: ${e.message}. Showing the last good data.`);
    if (prev.leagues?.[lg]) board.leagues[lg] = { ...prev.leagues[lg], stale: true };
  }
}
// ---------- results tracker ----------
// Saves the top picks before each game starts (first and last price seen), then grades them
// against the box score once the game is over.
const TOP_N = 10;
let hist = { picks: {} };
try { hist = JSON.parse(fs.readFileSync(HIST, "utf8")); } catch {}
const nowMs = Date.now();
const etDate = s => new Date(s).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const tierOf = ev => (ev >= 0.04 ? "Strong" : ev >= 0.015 ? "Lean" : "Thin");
for (const [lg, data] of Object.entries(board.leagues)) {
  if (data.stale || !LEAGUES_ON.includes(lg)) continue;
  const live = data.props.filter(p => Date.parse(p.start) > nowMs);
  const top = new Set();
  for (const side of ["Over", "Under"])
    live.filter(p => p.side === side && p.ev > 0).sort((a, b) => b.ev - a.ev).slice(0, TOP_N).forEach(p => top.add(p.id + "|" + side));
  for (const p of live) {
    for (const side of ["Over", "Under"]) {
      const key = p.id + "|" + side, s = side === "Over" ? p.over : p.under, h = hist.picks[key];
      if (!h && !top.has(key)) continue;
      const snap = { line: p.line, odds: s.odds, book: s.book, at: board.updatedAt };
      if (!h) {
        hist.picks[key] = { key, id: p.id, league: lg, player: p.player, bdlId: p.bdlId, team: p.team, opp: p.opp, game: p.game, start: p.start,
          marketKey: p.marketKey, market: p.market, side, open: snap, close: snap, ev: p.ev, prob: side === "Over" ? p.prob : 1 - p.prob,
          tier: tierOf(p.ev), usage: !!p.teammatesOut };
      } else {
        h.close = snap;
        if (top.has(key)) { h.ev = p.ev; h.prob = side === "Over" ? p.prob : 1 - p.prob; h.tier = tierOf(p.ev); h.usage = !!p.teammatesOut; }
      }
    }
  }
}
// grade finished games
const pending = Object.values(hist.picks).filter(h => !h.result && Date.parse(h.start) < nowMs - 3.5 * 3600e3);
for (const lg of Object.keys(LEAGUES)) {
  const L = LEAGUES[lg], mine = pending.filter(h => h.league === lg && LEAGUES_ON.includes(lg));
  const ids = [...new Set(mine.map(h => h.bdlId).filter(Boolean))];
  const rows = [];
  try {
    for (let i = 0; i < ids.length; i += 25) {
      const seasons = [...new Set(mine.map(h => L.season(new Date(h.start))))];
      rows.push(...await bdlAll(L.statsPath, { "player_ids[]": ids.slice(i, i + 25), "seasons[]": seasons }, 15));
    }
  } catch (e) { warnings.push(`${lg} grading: ${e.message}`); continue; }
  for (const h of mine) {
    if (!h.bdlId) { h.result = "void"; h.reason = "no stats match"; continue; }
    const d = etDate(h.start);
    const row = rows.find(s => s.player?.id === h.bdlId && (String(s.game?.date || "").slice(0, 10) === d ||
      Math.abs(Date.parse(s.game?.date) - Date.parse(h.start)) < 12 * 3600e3));
    if (!row) { if (Date.parse(h.start) < nowMs - 40 * 3600e3) { h.result = "void"; h.reason = "no box score"; } continue; }
    if (!L.played(row)) { h.result = "void"; h.reason = "did not play"; continue; }
    const v = L.markets[h.marketKey][1](row);
    if (typeof v !== "number") continue;
    h.actual = v;
    const line = h.close.line;
    h.result = v === line ? "push" : (h.side === "Over") === (v > line) ? "win" : "loss";
  }
}
// keep 150 days
for (const [k, h] of Object.entries(hist.picks)) if (Date.parse(h.start) < nowMs - 150 * 864e5) delete hist.picks[k];
hist.updatedAt = board.updatedAt;
fs.writeFileSync(HIST, JSON.stringify(hist));

board.credits = credits;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(board));
console.log("Wrote", OUT, "warnings:", warnings.length);
