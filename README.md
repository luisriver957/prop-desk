# Prop Desk

Personal NFL and NBA player-prop research. Three times a day a GitHub job pulls:

- **Odds and player props** from every major US sportsbook (The Odds API)
- **Player game stats and injuries** (BALLDONTLIE)

It works out a fair price for every prop, ranks the best overs and unders by expected value, and publishes the board to a website on GitHub Pages. The site also has an odds comparison table, a watchlist saved in your browser, and Intel, a Claude chat that reads the board.

Research only. It never places bets. Always confirm the price in the sportsbook's app.

## Cost (about $50 a month)

| Service | Plan | Price |
|---|---|---|
| The Odds API | START 20K (20,000 credits) | $30/mo |
| BALLDONTLIE NFL | ALL-STAR | $9.99/mo |
| BALLDONTLIE NBA | ALL-STAR | $9.99/mo |
| GitHub (Actions + Pages) | Free | $0 |
| Claude API for Intel (optional) | pay as you go | usually a few cents per question |

Each odds pull costs 1 credit per market per game. Expected use is about 11,000–13,000 credits a month, under the 20K plan. The job stops pulling odds when fewer than 1,500 credits are left (change `CREDIT_RESERVE` in the workflow).

## Setup

1. **Get the keys**
   - The Odds API: sign up at https://the-odds-api.com, choose START 20K, copy your API key.
   - BALLDONTLIE: sign up at https://app.balldontlie.io, subscribe to ALL-STAR for **NFL** and for **NBA** (one key covers both), copy your API key.
2. **Add them to this repository:** Settings → Secrets and variables → Actions → New repository secret.
   - `ODDS_API_KEY` = your Odds API key
   - `BDL_API_KEY` = your BALLDONTLIE key
3. **Turn on the website:** Settings → Pages → Source: *Deploy from a branch* → Branch: `main`, folder `/docs` → Save. After a minute the address appears at the top of that page (`https://<your-username>.github.io/prop-desk/`).
4. **Run the first update:** Actions tab → *Update board* → *Run workflow*. It takes a few minutes. When it finishes, refresh the website.
5. **Intel (optional):** create a key at https://console.anthropic.com, open the site's Intel tab → Intel settings, paste it in. It is stored only in that browser.

After that it updates itself at about 8:07 am, 1:07 pm and 4:37 pm Central, plus 10:13 am on Sundays. You can also run it any time from the Actions tab.

Note: GitHub Pages on a free account needs the repository to be **public**. Your API keys stay private in Secrets; only the board data and code are visible. GitHub may pause scheduled jobs in repositories with no activity for 60 days; the job's own commits count as activity.

## How the numbers work

1. **Market:** for each prop the main line is the one most books use. Each book's margin is removed and the fair chances are averaged.
2. **Recent games:** last 8 games this season, recent games weighted more, spread from the player's own swings with a floor. Questionable/day-to-day: −6%. Out/doubtful: removed. "Available" or "probable" tags don't change anything.
3. **Key teammate out:** if a key player (15+ pts NBA; starting QB or 45+ rush/rec yards NFL) is out but was playing in the last 10–16 days, his teammates' props get a "usage bump" tag and recent games can't push them toward the under.
4. **Final chance:** the market view, nudged by 15% of the gap to recent games and never more than 3 points (market only if the player can't be matched to stats).
5. **Edge:** final chance × payout at each book − stake. Best licensed US book per side (offshore books are listed but never picked; change `EXCLUDE_BOOKS` to adjust). Strong ≥ 4%, Lean ≥ 1.5%.

## Books

The updater asks for 10 named books (8 sportsbooks plus PrizePicks and Underdog), which costs the same as one region. PrizePicks and Underdog lines feed the Pick'em tab only; they're never used for the fair price or picked as the best price. Change the list with the `BOOKMAKERS` environment variable (comma-separated Odds API bookmaker keys; keep it at 10 or fewer).

## Settings

In `.github/workflows/update.yml`:
- the schedule (`cron` lines, UTC)
- `CREDIT_RESERVE`

In `scripts/update.mjs`:
- which markets to pull (`markets` per league; fewer markets = fewer credits)
- how far ahead to look (`windowH`: 96 hours for NFL, 30 for NBA)

Add `LEAGUES: "NBA"` to the workflow's `env` to pull only one league.

Gambling problem? Call 1-800-GAMBLER.
