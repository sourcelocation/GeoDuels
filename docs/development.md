# Development notes

For local setup, see [Running GeoDuels yourself](../README.md#running-geoduels-yourself).
Commands below run from the repository root unless shown otherwise.

## Backend

Generated sqlc output is ignored. Generate it before building or testing a clean
checkout and after changing SQL queries or migrations; do not edit generated files.

```sh
cd backend
go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.30.0 generate
go test ./...
go vet ./...
```

### Module boundaries

Each directory under `backend/internal` is a module, drawn around the data it
changes. Staff operations live in the module that owns the data and check
`pkg/staff` capabilities themselves; `internal/staff` only manages role grants.
A module calls only the queries in its own files under `db/queries`. When
another module must write in the same transaction, the owner exports a function
that takes the caller's transaction, such as `badges.AwardBadgeTx` or
`accounts.ResetNicknameTx`; staff actions are audited through `audit.Record`.
`internal/architecture` enforces query ownership and the allowed module imports
as part of `go test ./...`.

A type lives in the slice that owns it; there is no shared package of types.
Entities stay in their module (`internal/*`, or `pkg/gameplay` and `pkg/matchkind`
for matches) and carry JSON tags only when that JSON is how they are stored,
such as a replay or a match config. What clients send and receive are DTOs
defined beside the handler that speaks them in `services/api`, `services/matchmaker` or
`services/gameplay-node`, mapped from entities explicitly; match state reaches
clients only through the `Client*` views in `pkg/gameplay`.

### Matches

A match's kind (`pkg/matchkind`) is its one description: rated or not, which maps it plays, who may
be in it, and whether starting another match replaces it. Its row in `match_sessions` is the only
record of it while it runs; nothing about matches lives anywhere else.

- `services/matchmaker` creates every match, and nothing else does. Players ask it directly under
  `/matchmaking`: to wait in the ranked queues, or to start a match alone or with their party. A start
  takes its players' queue tickets, checks they may play, and writes the match and its seats in one
  statement, all in one transaction (`start.go`). A player holds at most one unfinished seat
  (`match_participants_one_active`). The queue is the `queue_tickets` table: any number of replicas
  pair it at once, each locking the tickets no other holds, the moment someone joins and every second
  after (`internal/queue`, `pairing.go`). Which ranked queues are offered is the `ranked_queues` setting.
- A gameplay node holds a lease named `gameplay-node:<id>` in `control_plane_leases`, picks up
  waiting matches itself and stamps them with the lease's fencing token. It picks a match's rounds on
  its map and reads its players at pickup; nothing stores the rounds ahead, and the replay records the
  ones played. A match is live while that lease holds (`gd_match_status`); a node that dies takes its
  matches with it within the lease's ten seconds. A new match frees its players' seats in such
  matches itself; the storage job only records their end so the rows can be cleaned up.
- A map's plays and trending score are counted from match history by a periodic job
  (`maps.RefreshStats`), so nothing a match does writes its map.
- Clients read `GET /api/v2/matches/{id}` and play over `/live/matches/{id}`, which the gateway
  forwards to the node running the match.

Every process keeps a copy of the site settings (`pkg/sitesettings`): maintenance, the ranked season,
the gameplay maps and the ranked queues, read in one query at start and once a minute after. A process
that writes a setting rereads its copy at once. A write that depends on the season reads it in its own
transaction instead.

### Live

Two services handle what people see as it happens, and both can run at any number of replicas:

- `services/api` answers HTTP. Everything anyone does is an HTTP call, answered in its response, and
  anything that happens that someone didn't ask for in that request is published after it commits, to
  the person's NATS subject (`pkg/live`), as the JSON the browser gets. The matchmaker publishes its
  own events (`queue.updated`, `match.started`) the same way.
  A transaction elsewhere that needs people told asks for a River job on the `live` queue, which the
  API works once it commits (`jobs.Teller`).
- `services/gateway` holds the browser's sockets and has no database. It forwards what's published
  without reading it, and asks the API about everything else over `/internal/live/*`, which isn't routed
  publicly.

Nothing is kept along the way, and nothing has to be: every connection starts with a `session` event
holding everything the client needs, read after subscribing, so losing an event only delays it until the
next reconnect. A client too far behind is disconnected, and a gateway that loses NATS asks all its
clients to reconnect. Each event has an example in `tests/shared/live-events.json`, which the server's
and the web client's tests both check; `UPDATE_FIXTURES=1 go test ./services/api` rewrites the API's. A party
has a `revision`, and clients keep the highest they've seen.

Everything a person is told is one of two things:

- A **conversation item** (chat): a message, or a friend request or party invitation, which stay in their
  own tables and appear as items. The server words each one and says what can be done about it, as
  `actions` of `{label, post, open}`; the same item with `notify` is a toast. No client code knows what
  any of them are for.
- An **inbox message**: something to read, with no actions, like a badge, a ban or a warning
  (`internal/inbox`). Reading a warning acknowledges it.

Who is online is the unlogged `gateways` and `live_connections` tables (`internal/presence`). Each gateway
reports what it holds every 15 seconds, which repairs anything missed, and a gateway that stops reporting
is swept by any API replica. Anyone connected counts as online, signed in or not. A person's last
connection closing, after a few seconds' grace for reloads, takes them out of the queue.

## Frontend

```sh
npm --prefix web run lint:architecture:strict
npm --prefix web test
(cd web && npx tsc --noEmit)
npm --prefix web run build
```

### How pages are served

The server renders the same interface the browser runs, from public data only, and keeps the result
(`web/lib/cached-page.ts`): a page is served from memory and rebuilt in the background at most once a
minute. If rebuilding fails, the last good page keeps being served. Everything personal or live is
the browser's: it reads `/api/bootstrap`, fetches what the player needs and opens its sockets.

- Whatever a page's `load` puts in `queries` is what its own `useQuery` calls find, so crawlers get
  real content from the normal components. Use the same query keys, under the anonymous user.
- Nothing about a player reaches the server's render: effects don't run there, so the one
  `authGateway` and `homeRuntime` in the process stay empty. Their constructors acquire nothing; browser
  resources open in `start()`, called from an effect.
- `router.isReady` is false on the server for these pages. Don't read it while rendering.
- A map a visitor can't see might be private to someone signed in, so it is `noindex` rather than a 404.
- Links to pages built on request (`/maps/[id]`, `/players/[id]`, `/match/[id]`) use `prefetch={false}`:
  a list of them would otherwise build every page it shows.

`SITE_URL` and `API_URL` are read by the web server only. The browser calls `/api` on its own origin
and gets what it needs of the API's configuration from `/api/bootstrap`: the sign-in providers configured
and `GOOGLE_EMBED_KEY`. `TURNSTILE_SITE_KEY` reaches it only with a guest sign-up past its address's limit.

## Local infrastructure

`docker compose up -d` runs Postgres and NATS, and nothing else: `overmind start` runs the rest on this
machine from the `Procfile`. The Go services run under Air, pinned in `backend/tools`, which rebuilds
and restarts each one when its code changes. They read `.env`, then `backend/dev.env` for what compose
would give their containers. The web app reads `.env` and takes port 24000.

`overmind connect api` attaches to one process, `overmind restart api` restarts it, and `overmind quit`
stops them all. The moderation worker and Discord bot aren't started by default (`.overmind.env`), since
playing doesn't need them and the bot needs a token; `overmind start -l api,gateway,matchmaker,gameplay,web,moderation`
picks exactly which processes run.

Migrations are goose files in `backend/db/migrations`. Each service that uses the database applies them
when Air rebuilds it, so saving a new one is enough. `go run ./cmd/migrate status` (from `backend/`, with
`POSTGRES_URL` set) lists them, and `go run ./cmd/migrate down` rolls back the latest. Postgres is at
`postgres://geoduels:geoduels@localhost:24003/geoduels?sslmode=disable`. After changing `.env`, run
`overmind restart`.

## Official maps

Official maps are made with [Vali](https://github.com/slashP/Vali) from the configs in `maps/config`, after the
style of slashP's An Informed World: three in four locations lie within 2 km of dense coverage (at least
100 locations within 500 m), and the rest anywhere, weighted by that map's countries and subdivisions. A
country map grows with the square root of its coverage, from 100 locations up to 20,000.
`maps/scripts/generate-official-maps.mjs` generates the World map and one map per downloaded country, and
writes a manifest of them:

```bash
vali download --country "*"
node maps/scripts/generate-official-maps.mjs --out out --world-map-id <the World map's id>
```

`maps/scripts/publish-official-maps.mjs` publishes them through the same API the web client uses, as you. It
takes a manifest of `{ "file", "region" }` entries (`country:VN`), or `{ "file", "mapId" }` for a map
without a region such as the World map. A region that already has an official map gets its locations
replaced in place; one that has none gets a new map, created from your account and marked official.
Staff who manage maps aren't held to a creator's upload limits.

```bash
GEODUELS_ACCESS_TOKEN=<your access token> node maps/scripts/publish-official-maps.mjs --manifest out/official-maps.json
```

Without `--publish` it only prints what it would do. It stops at the first map that fails, such as when
the 15-minute access token expires, and a run with the same manifest picks up where the last one stopped.
