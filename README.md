# Minnex User

The shared picture of you. Each Minnex app sees part of your life: Photos sees where you were, Finance where you paid, Health where you ran. Minnex User puts what they know together into one record per fact (a trip, a stay, a home, a place) and gives the richer record back to every app.

A trip that Photos finds from photo positions, that Finance sees from card payments abroad, and that Health sees from a run in another city becomes one trip: its days cover all the evidence, its destinations and countries hold what each app saw, and each field says which app gave it. What you correct always wins, also when the apps look again.

Everything stays on your computer. Minnex User listens only on `127.0.0.1` and talks to nothing outside your computer.

This is the first version. It is a background service without a window: apps start it when they need it, it stops by itself when it is idle, and you can use it from the command line and from an assistant through MCP.

## What it keeps

| Kind | What it is | Who adds to it in v1 |
|---|---|---|
| person | You. Minnex User keeps one person record, the owner. | Your own card in Minnex Contacts |
| home | Where you lived, with the people who lived there with you | You, in Photos; Finance (towns); your own card |
| workplace | Where you worked, studied or had clients, with your periods there | You, in Photos; your own card |
| place | A place you named, or a place of a workout | You, in Photos; Health |
| stay | A time at one place | Photos (location history), Health (workouts) |
| trip | Days away, with destinations, countries and the people with you | Photos, Finance, Health |
| chapter | A period of your life: a move, a project, a loan paid off | Finance |
| milestone | A day that mattered | Finance, Health |

Facts about other people are in Minnex Contacts. Other people appear here only as links to their Contacts records.

## How facts come together

- **Claims.** Each app sends everything it now infers for one kind, for example all its trips. Minnex User finds what changed: new facts, changed facts, and facts the app no longer sees. A late retry of an older run is refused, so it never replaces newer claims.
- **Joining.** Claims of different apps join one record when they are about the same fact. Two trips join when their days overlap and they share a destination town, a country or a person: overlapping days alone are not enough. Stays and places join by distance, homes by address or distance and time.
- **Combining.** Days and times cover all the joined evidence. Lists (destinations, countries, people) hold what every app saw. A single value, such as a title, comes from your correction, else from the strongest claim; the values that lost are kept as alternatives.
- **Provenance.** Every field, and every element of a list, names the claims or the correction that gave it.
- **Review.** Records that may need a look (low confidence, dates that conflict, a long gap, a possible duplicate) are on a quiet review list. Minnex User never asks you to confirm.

## Your corrections

You correct records in the apps (or with `minnex-user correct`). A correction can set or clear fields, add or remove people and destinations, reject a record, restore it, merge records, or create a record that only you can give, such as a home.

- A correction is kept for good. When the apps write their claims again, your correction still wins.
- Each correction has the id that the app gave it. Sent again, it is applied once: Minnex User returns what it stored before and changes nothing.
- Corrections apply in the order in which you made them, not the order in which they arrive. An edit made while Minnex User was stopped waits in the app and arrives later in its right place.
- Minnex User keeps one person record, you. Its id stays when your Contacts card changes, so corrections and links to it stay too. When an app creates your person record and it exists already, Minnex User stores that create as an edit of your record; nothing is refused, and the order in which you made the edits decides.
- An assistant cannot know when you acted, so a correction from an assistant (MCP) that is dated in the future is stored with the present time. It can never win over the edits you make later.
- Minnex User never drops a correction. If it cannot apply one now (for example the record is gone until an app sees it again), it keeps it and says why.

## Install

Minnex User comes with every Minnex app: the app's installer puts a packaged copy in the Minnex services folder, and the app starts it when it needs it. A packaged copy runs on its own pinned Node.js runtime, so it does not use or need a Node.js that you installed, and an app update never breaks it.

To build it yourself, you need Node.js 22.13 or later and pnpm:

```bash
pnpm install
pnpm build
```

The command is `minnex-user` (`node dist/bin.js` in this folder).

## Packaged copies

`node scripts/package.mjs --target <target> --out <folder>` (after `pnpm build`) makes an installed copy for one target: `win-x64`, `win-arm64`, `osx-arm64`, `osx-x64`, `linux-x64` or `linux-arm64`. Make a macOS or Linux copy on macOS or Linux.

```
minnex-user-<version>-<target>/
  service.json            {"format": "minnex.service/1", "app": "user", "version", "command": "minnex-user.exe", "args": ["app/dist/bin.js", "serve"]}
  minnex-user.exe         the pinned Node.js runtime, under the name of the service (minnex-user on macOS and Linux)
  THIRD-PARTY-NOTICES.md  third-party notices and license texts for every bundled runtime dependency
  app/                    package.json, LICENSE, README.md, single bundled dist/bin.js, and migrations/ (no node_modules, no links)
  licenses/               the Node.js license
```

The script also writes the folder as one `.tar.gz` with its SHA-256. The runtime is pinned in `packaging/runtime.json`: Node.js 24.21.0, each archive checked against its SHA-256 before use. Minnex User uses the SQLite that is built into Node.js (`node:sqlite`), so a packaged copy has no native module to build for each runtime.

The installers put the copy in `<services>/user/`: `%LOCALAPPDATA%\Minnex\Services` on Windows, `~/Library/Application Support/Minnex/Services` on macOS, `$XDG_DATA_HOME/minnex/services` on Linux, or `MINNEX_SERVICES_DIR`.

## Updates

When an app finds a newer installed copy than the one that runs, its launcher (`ensureUser` of `@tjalve/minnex-user-client`) sends `POST /v1/drain` to the copy that runs. That copy gives up its lock and the app record at once, finishes the calls that it holds, and stops; calls that arrive meanwhile get 503 `draining`, and the client sends them to the newer copy. So an update takes effect at once, and no call is lost or runs twice. A copy stops at the latest after its drain time, 60 seconds (`minnex-user serve --drain-timeout-seconds`).

## Your data

Minnex User keeps everything in one folder, `~/Minnex/User` (on Windows `C:\Users\<you>\Minnex\User`), in the database `user.db`. Back up this folder with your own tool; Minnex makes no backups. Your corrections are the only part that you made; `minnex-user corrections export` writes them as JSON Lines.

To use another folder, set `MINNEX_USER_HOME`, or pass `--data <folder>` to a command. When Minnex User runs with another folder, a command with `--data` does its work itself, on the folder you named. `MINNEX_HOME` moves all Minnex folders, for a test run. If the folder you chose is missing (a disconnected drive), Minnex User stops and says so instead of starting empty.

## Use it

```bash
minnex-user serve                                  # run the service; it stops after 10 minutes without a call
minnex-user serve --idle-exit 60                   # or after 60 seconds (0: never); also MINNEX_USER_IDLE_EXIT
minnex-user trips                                  # every trip, with the apps that gave it
minnex-user trips --from 2025-05-01 --to 2025-05-31
minnex-user stays | places | homes | workplaces | persons | chapters | milestones
minnex-user show <record-id>                       # every field with the claim or correction that gave it
minnex-user correct <record-id> --set "title=Lisbon and Sintra"
minnex-user correct <record-id> --set 'countries=["PT","ES"]'
minnex-user correct <record-id> --clear title      # the apps' value again
minnex-user correct <record-id> --reject           # the fact is wrong; --restore undoes it
minnex-user corrections                            # in the order they apply
minnex-user corrections export --out corrections.jsonl
minnex-user claims write photos-trips.json         # what an app sends: { scope, generation, claims }
minnex-user claims list photos.trips
minnex-user changes --since <cursor>               # the change feed that apps keep their copy with
```

Every command takes `--json`. When the service runs, each command goes to it; when it does not, the command does the work itself.

The commands that every Minnex app has:

```bash
minnex-user call user.trips.list '{"from":"2025-01-01"}'
minnex-user capabilities [--json]
minnex-user about
minnex-user doctor
minnex-user mcp                                    # the MCP server, over standard input and output
```

## For apps

When it runs, Minnex User writes its app record `user.json` in the Minnex apps folder, with the address (`http://127.0.0.1:<port>`) and the token file of this start. A new start has a new port and a new token. Calls are `POST /api/v1/<capability>` with `Authorization: Bearer <token>`.

| Capability | Does |
|---|---|
| `user.claims.write` | Replaces the claims of one producer scope, for example `photos.trips`. HTTP and the CLI only. |
| `user.claims.list` | The claims of a scope, each with its record. |
| `user.corrections.write` | Stores corrections, at most 500 in one call. |
| `user.corrections.list` | The corrections, for one record or all. |
| `user.changes.list` | The change feed: one change per new record version, after a cursor. |
| `user.<kinds>.list`, `user.<kinds>.get` | The records of each kind: `persons`, `homes`, `workplaces`, `places`, `stays`, `trips`, `chapters`, `milestones`. |

The producer scopes of this version are `photos.trips`, `photos.stays`, `finance.homes`, `finance.trips`, `finance.chapters`, `finance.milestones`, `health.stays`, `health.places`, `health.trips`, `health.milestones`, `contacts.persons`, `contacts.homes` and `contacts.workplaces`. Homes, workplaces and named places that you enter in an app are records you made (`create` corrections), never claims, so a new photo library cannot remove them.

A list takes `from` and `to` (records whose dates overlap), `person` (records that list that person: your person id or a Contacts person), `review`, `includeRejected`, `limit` and `cursor`. A link to your own Contacts card reads as your person id, and a link to a Contacts person that was merged reads as the person it was merged into, while Contacts runs.

The MCP server has every read and `user.corrections.write`. Claims come only from apps.

The full contract is [user-records.md](https://github.com/ZarK/minnex.core/blob/main/contracts/user-records.md) with [facts.md](https://github.com/ZarK/minnex.core/blob/main/contracts/facts.md) in minnex.core.

## Proof run

`bash scripts/proof.sh <empty folder>` runs the real CLI, HTTP API and MCP against a scratch install: three producers write made-up claims (`scripts/proof/`), one fused trip shows the source of each field, a correction survives the claims written again, the same correction sent again is applied once, and after an idle stop and a new start the data and the change feed continue. A second scratch install then takes the contract fixtures of minnex.core (`scripts/proof/contract/`) and the files in `scripts/proof/b/`: a home you made that Finance and Contacts confirm, a stay that Photos and Health join, a place from Health and a place you named, your person record from Contacts with the 'link me' edit and a second create, held corrections, the person filter, your card under a new Contacts id, and `--data` while the other install runs.

The drain proof uses two packaged copies, an older and a newer version, and the real client of minnex.core: `node scripts/proof-drain.mjs --client <minnex.core>/packages/user-client/dist/index.js --old <copy> --new <copy>`, with every Minnex folder pointed at a scratch folder: `MINNEX_HOME`, `MINNEX_ARCHIVE_HOME`, `MINNEX_APPS_DIR`, `MINNEX_USER_HOME` (made first), `MINNEX_SERVICES_DIR`, and `LOCALAPPDATA` on Windows, `HOME` on macOS, `HOME` and the `XDG_*` folders on Linux. The script refuses to run without them. `ensureUser()` starts the older copy from the services folder; claims and a correction go in; while the first client sends 40 corrections, the newer copy is installed and a second `ensureUser()` lets it take over; every correction is stored once, and the data, the change feed and the CLI continue in the newer copy. Then a drain with a call in flight shows `held: 1`, `GET /health` with `draining`, a new call refused with 503 `draining` and sent on by the client, and the held call stored.

## License

Minnex User is free software under the GNU Affero General Public License, version 3 or later ([LICENSE](LICENSE)). The Minnex libraries in `vendor/` are MIT licensed. Third-party software: `zod` 4.6.7 (MIT) and `@modelcontextprotocol/sdk` 1.32.1 (MIT); a packaged copy also carries Node.js 24.21.0 (MIT, with the licenses of its bundled parts in `licenses/node-LICENSE.txt`). With their own dependencies, the installed packages are under MIT, ISC (`inherits`, `isexe`, `once`, `setprototypeof`, `which`, `wrappy`, `zod-to-json-schema`), BSD-3-Clause (`fast-uri`, `qs`), and BSD-2-Clause (`json-schema-typed`); `pnpm licenses list --prod` lists each one.

For commercial licensing inquiries (for organizations that cannot use AGPL-3.0 or commercial use of Minnex-trained models), contact [licensing@minnex.app](mailto:licensing@minnex.app).

## Privacy and security

- Privacy: [PRIVACY.md](PRIVACY.md)
- Security: [SECURITY.md](SECURITY.md)
