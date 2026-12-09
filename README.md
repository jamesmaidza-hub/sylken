# sylken

Pharmacy stock, till and dispensing software for Botswana, built to replace Compharm (RxWin, StockWin, POSWin) and to be sold to other pharmacies later.

Built so far: **stage 1, items and stock**, **stage 2, till and cash-up**, and **stage 3, dispensing**. It runs beside Compharm as a test system, fed from Compharm's report exports, until BOMAid claims are built too (see `docs/plan.md`).

## What stage 1 does

- **Item master**: stock code, barcodes, description, pack size, loose-unit selling, cost (last and weighted average), retail, VAT, per-item markup, drug schedule, bins, status.
- **Stock ledger**: every change to stock is an append-only movement in whole units (opening, receipt, sale, dispense, adjustment, stock take, returns, transfers). On-hand is kept by the database, never typed in.
- **Receiving**: supplier invoices with free (bonus) stock, VAT totals, duplicate-invoice check, and re-pricing from the markup rule when posted.
- **Stock take**: whole shop or one bin, scan-to-count with "add" for items on several shelves, differences valued at cost. Sales made during the count are kept.
- **Adjustments** with reasons (damaged, expired, theft, own use, found, count correction, sample, other).
- **Min/max ordering**: the same rule as Compharm (every item at or below min, order up to max), exact and whole-pack quantities, CSV download, plus suggested levels from average daily usage.
- **Reports**: stock value, negative stock, dormant stock, adjustments, GP exceptions, quarantined items, stock card and price history per item.
- **Compharm import**: item list, min/max, 12-month usage and monthly sales exports.
- **Sales velocity** (Items → Velocity): import Compharm's Stock Usage report one week at a time from the screen, and see per item the sales per day, weeks sold, weeks that look like an empty shelf, the trend and the week-to-week swing, with just-in-time min/max per ABC class (A every day, B weekly, C every few weeks, slow C on request) and what to order.
- **Keyboard first**: F2 items, F3 receive, F4 stock take, F5 dispensary, F6 order, F7 reports, F8 settings, F9 till, F10 cash-up, `/` to search, arrows and Enter to pick. A scanned barcode opens the item directly.

## What stage 2 adds: the till and cash-up

- **Till screen** (`/till/`, F9): scan or search, `3*code` for three packs, `15u*code` for loose units, F4 quantity, F6 price change or discount %, F5 pay, F8 refund, F9 petty cash, F10 payment on an account, F12 reprint the slip. Slips print on an 80 mm printer through the browser.
- **Touch screen layout**: a button in the till's header switches to big buttons: the shop's own quick-sale items (set under Settings → Till quick buttons, each with a label and colour), a number pad (type 3 then tap an item to sell three), and Quantity, Change price, Void line, Void all, Script, Refund, Reprint and Pay. Each till remembers which layout it uses.
- **Tenders**: cash (with change, rounded to 5 thebe), card, cheque, EFT / direct bank, customer account (within its credit limit) and medical aid, split any way on one sale. Slips show the VAT included and the shop's VAT number.
- **Works offline.** The till keeps the item list, its open run and every sale in the browser, and sends them when the server can be reached. Each sale has an id the till made, so a sale sent twice is recorded once. Sales are recorded even if the item was quarantined or stock would go negative, because they already happened. Anything the server can't accept is kept under Cash-up → till problems, never dropped.
- **Till runs**: each drawer session is a numbered run with its opening float. A run can be opened while offline.
- **Cash-up** (F10): count cash, card batch and cheques per run; sylken shows expected against counted and the surplus or shortage per tender. Assistants count blind: the expected figures appear once the run is closed. A sale that reaches the server after its run was cashed up is kept, flagged as late and shown on the run.
- **Sales summary** laid out like POSWin's: cash analysis per run (cash, card, cheques, total till, counted, surplus, direct bank, assistants), then the payments, bank deposit and turnover blocks, with warnings for runs not cashed up or late sales.
- **Customer accounts**: account sales and payments at the till, statements, corrections, and a debtors age analysis.
- **Reports**: daily sales (takings, VAT, cost, GP, by tender and assistant) and sales GP per item with discounts given, both with CSV. Trading days are counted in the shop's own time zone (Africa/Gaborone).
- **Sales are never edited or deleted**; a mistake is put right with a refund.

## What stage 3 adds: dispensing

- **Patients** (F5): search by surname (and first name), ID number, member number or phone. Main members and dependants: a member number finds the whole family, and dependants use the main member's medical aid. Usual doctor, customer account, notes, and allergies and alerts that show on every script.
- **Doctors and medical aids**: the shop's own lists. A medical aid can carry a message shown on its members' scripts.
- **Scripts**: pick the patient, doctor and script date, then add lines: item (scan, code or name), quantity in units or packs, how much to give now, directions (a code like `1T3D` becomes "Take ONE tablet THREE times a day"), supply days, repeats, ICD-10 codes and "patient pays" for lines the medical aid shouldn't be billed for. A script stays under unfinished scripts until it is dispensed or discarded.
- **Checks before dispensing**: allergies and alerts must be ticked off, a line whose item matches an allergy is flagged, quarantined items are refused, scheduled items need the doctor, and short stock needs the pharmacist's override.
- **Dispensing** gives the next script number (carrying on from Compharm's), takes the stock, records what is owed and splits the total between the medical aid and the patient. The script can't be changed after that; it can be reversed, which puts the stock back.
- **Labels**: one per line handed over, with the shop, patient, item, quantity, directions, date, script number, doctor and dispenser. Label size is a setting.
- **Owed items**: a list of everything still owed, handed over in one go or bit by bit, each with its own label.
- **Repeats**: "Give a repeat" starts a draft of the lines with repeats left; repeats run out after a set number of days.
- **At the till**, F2 brings a script in by number with the medical aid share already taken; the patient pays the rest by any tender, or on their account.
- **Script book** and the **register of scheduled medicines** (from the stock ledger, with patient, ID, address, doctor and running balance), both with CSV.

## What stage 4 starts: medical aid claim files

- **Claim files** (Dispensary → Medical aid claims): pick the medical aid and the dispensing days, and sylken lists every dispensed script billed to it, ready or with what must be fixed first (no NAPPI code on a line, no practice number for the doctor, no date of birth, no member number). One button makes the batch file and keeps it for download.
- **Format**: Allegra Connect XML for batch claim submissions (v1.09), the format AFA sent for Pula Medical Aid Fund: one `<ClaimBatch>` with a header, a `<Claim>` per script (provider type BP, the pharmacy's practice number, the prescriber's practice number, membership, totals, NAPPI lines with quantity, days supplied, dispensing fee, VAT and ICD-10 codes) and a trailer. Files are named like `ClaimsFile28102026_001.xml`.
- **Each script is claimed once.** Lines marked "patient pays" stay out. A script reversed after it was sent goes in the next file as a reversal. A test file is marked `testClaim=true` and doesn't count as claimed, so it can be made as often as needed. Files are never changed once made.
- **Set up**: the pharmacy's practice number and each medical aid's scheme code go in Dispensing settings.

## Checked against Compharm

Loaded with the Friends Pharmacy exports of 30 Sep and 8 Oct 2026:

| | |
|---|---|
| Items imported | 7,317 of the 22,682 in the item list: those that appear in the min/max, usage or sales exports. The other 15,365 are Compharm's product file and are skipped (`--all` brings them in) |
| Active / dormant / quarantined | 2,069 / 5,157 / 91 |
| Min/max order report | **1,581 of 1,581 lines match** Compharm's 30 Sep report, same items and same order quantities (run `npm run check:minmax`) |

Dormant items appear in an export but had no stock, sales or purchases in the last year. They stay searchable but are kept out of counts and lists. Quarantined items came in with no description, no cost, no retail price, or an impossible cost (for example P13,387,138.67); they can't be sold until fixed.

## The online shop

A public reserve-and-collect shop at `/shop/<tenant slug>`. Customers browse the over-the-counter range, build a basket and reserve it with a name and phone number. They pay in store. Orders appear under Till, Online shop orders.

- Items, prices and stock are read live from sylken. An item is shown only if it is ticked "Sell on the online shop", is active, has a schedule at or below the shop's limit (prescription-only and scheduled medicines never show) and has a retail price. A database trigger enforces this on order lines too.
- Reserving holds whole packs back from the website for the hold time. Stock itself only leaves when the till sells the items, so ring them up and mark the order "Collected and paid".
- Customer name and phone are encrypted at rest. The order link carries an unguessable token. Pages use a strict CSP, and orders and lookups are rate limited.
- To open the shop: Settings, Online shop settings, tick "The shop is open", choose the schedule limit, then "Publish items".
- On an order, "Ring up at the till" opens the till with the packs loaded at the till's own prices. Photos: on an item's page staff take or choose a photo; it is shrunk in the browser and shown on the shop card. Not yet: there are no SMS or WhatsApp notifications (staff get a WhatsApp/call link on the order). The basket needs JavaScript.

## Stack, and why

| Part | Choice | Why |
|---|---|---|
| Language | TypeScript on Node 22 | One language for server, screens and the offline till to come |
| Web | [Hono](https://hono.dev), server-rendered pages | Fast, tiny, no front-end build step for the back office |
| Database | PostgreSQL 16 | Row-level security for many pharmacies on one database; reliable; free |
| Hosting | One small cloud server running Docker Compose (Postgres, app, Caddy for HTTPS) | *Estimate:* about P100–150 a month for the first several pharmacies, against P3,000 a month for Compharm |

**Built for many pharmacies from day one.** Every table carries a `tenant_id`, and PostgreSQL row-level security means one pharmacy's session cannot read or write another's rows, even through a bug in a query. Shop rules (VAT, default markup, rounding, negative stock, min/max days, the highest believable cost) are settings per pharmacy, not code. Items whose Compharm price doesn't follow the shop's default markup keep their own markup, so re-pricing on receipt doesn't move prices the shop set on purpose.

**Offline tills.** The till is a small browser app (`src/web/till/`) with a service worker, so the page itself loads without internet once it has been opened. It sends what it recorded to `POST /api/till/sync` in the order it happened; runs, sales and till entries carry ids the till made, so resending is harmless. Service workers need HTTPS (Caddy provides it) or `localhost`.

**Units, not fractional packs.** Compharm shows stock like "0.53 packs". sylken stores 53 units and shows "53/100". Min/max levels stay fractional because Compharm calculates them from usage.

## Running it

Needs Node 22 and PostgreSQL 16.

```sh
npm install
cp .env.example .env            # then set the passwords; export the variables
npm run migrate                 # creates tables and the sylken_app role
npm run tenant:create -- --slug friends --name "Friends Pharmacy" --email you@example.com --owner "Your Name" --password '...'
npm run import:compharm -- --tenant friends \
  --items Item_List_Cost_Retail_30Sep26.xlsx --minmax MinMaxLevel_30Sep26.xlsx \
  --usage Stock_Usage_History_All_08Oct26.xlsx --sales Sales_Oct2025_All_Items.csv \
  --report import-report.json
npm run check:minmax -- --tenant friends --minmax MinMaxLevel_30Sep26.xlsx
npm start                       # http://localhost:3000
```

The import only runs into an empty pharmacy, and by default skips item-list lines that appear in no other export; new items come in on supplier invoices. `import-report.json` lists every item it quarantined or had questions about.

### Logins and roles

Each person has their own login with one or more roles: counter assistant, dispenser, pharmacist, manager. What each role may do is in `src/security/roles.ts`, and the permission every screen needs is in `src/security/routes.ts`; a screen missing from that table is refused. The first login made by `tenant:create` is pharmacist + manager. Managers add the others under **Users**.

Pharmacists and managers choose a second PIN at their first login and type it after the password every time; a manager resets a forgotten one. If the only manager is locked out or forgets their PIN, whoever runs the server can run `npm run user:reset -- --email you@example.com --unlock --reset-2fa`.

Sensitive fields will be encrypted with a key kept outside the database: `SYLKEN_DATA_KEY` if set, otherwise `data/sylken.key`, created on first use. **Back that key up separately from the database**; without it everything encrypted with it is lost. Security requirements and what is and isn't covered: `docs/security/requirements.md`.

To deploy on a server: set `POSTGRES_PASSWORD`, `APP_DB_PASSWORD`, `SYLKEN_DATA_KEY` (`openssl rand -base64 32`) and `DOMAIN`, then `docker compose up -d` and `docker compose run --rm app npm run migrate`.

## Tests

```sh
TEST_ADMIN_URL=postgres://postgres@localhost:5432/postgres npm test
SYLKEN_SEED_DIR=/path/to/compharm/exports npm test   # also checks the real exports
```

Tests run against a real PostgreSQL database that is recreated each run. Pharmacy data is never committed to this repository; the real-export test only runs when `SYLKEN_SEED_DIR` points at the files.

## Layout

```
migrations/         SQL schema, applied in order
src/domain/         business rules: items, stock ledger, receiving, stock take, min/max, till, cash-up, accounts, sales reports, patients, scripts, settings, auth
src/import/         Compharm export readers and the import
src/web/            screens (Hono JSX) and the JSON API
src/web/till/       the till app that runs in the browser (plain JavaScript, no build step) and its service worker
src/cli/            migrate, create tenant, import, check min/max
test/               automated tests
docs/plan.md        stages and open questions
```
