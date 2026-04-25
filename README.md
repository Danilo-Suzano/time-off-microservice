# Time-Off Microservice

ReadyOn-side authority for orchestrating employee time-off requests against external HCM systems (Workday, SAP SuccessFactors). Treats the HCM as the Source of Truth for balances, while serving low-latency reads from a local projection and reconciling drift via batch ingest. Implements the transactional outbox pattern with mandatory HCM read-back, end-to-end idempotency, optimistic concurrency on balances, and an append-only ledger for forensic drift attribution.

## Architecture summary

Full design rationale lives in [TRD.md](TRD.md) (executive summary, problem statement, ASCII component + sequence diagrams, data models, balance integrity strategy, HCM sync strategy, error handling, test strategy, alternatives considered).

```
HTTP  →  Controllers  →  Services (validation, optimistic lock, outbox enqueue)
                                  │
                                  ▼
                          SQLite (TypeORM) — balances, requests, ledger, outbox
                                  ▲
                                  │
   OutboxWorker (poll → claim → HCM call → READ-BACK → confirm/retry/reject)
                                  │
                                  ▼
                          HCM Adapter (Mock / Workday / SAP)
```

Reconciliation runs on every HCM batch corpus arrival: per-row classifier produces `EXTERNAL_HCM_MUTATION`, `LOST_READYON_WRITE`, `IN_FLIGHT`, or `UNKNOWN`. HCM is always the SoT — auto-adopt-and-alert on lost writes.

## Prerequisites

- **Node.js** ≥ 20.x (uses ES2021 target, built-in `crypto`, `node:test`-friendly toolchain)
- **npm** ≥ 9 (or pnpm/yarn equivalent)
- A POSIX or Windows shell. SQLite needs no separate install — `sqlite3` is bundled as a dependency.

## Setup

```bash
# Clone
git clone <repo-url> time-off-microservice
cd time-off-microservice

# Install
npm install

# Run dev server (auto-reload, listens on :3000)
npm run start:dev

# Production build + run
npm run build
npm run start:prod
```

Verify boot:

```bash
curl http://localhost:3000/v1/health
# {"status":"ok","uptime":...}
```

## Tests

```bash
npm test              # all 5 suites, 17 tests
npm run test:watch    # watch mode
npm run test:cov      # coverage report → ./coverage
```

Specs cover every TRD §9.4 scenario: happy path → CONFIRMED, HCM 200-but-write-didn't-apply (`WRITE_LIES_NO_OP`) → eventual `FAILED`, HCM 5xx-but-applied → CONFIRMED via read-back, HCM 4xx → terminal REJECT, two concurrent approvals against insufficient balance → exactly one accepted, anniversary credit batch → `EXTERNAL_HCM_MUTATION` auto-adopted, missing-confirmed-write batch → `LOST_READYON_WRITE` P1, idempotency replay (same body cached, different body 409).

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP listen port |
| `DB_PATH` | `time-off.sqlite` | SQLite file path. Ignored when `NODE_ENV=test` (uses `:memory:`) |
| `NODE_ENV` | unset | `test` switches DB to in-memory SQLite |
| `DB_LOGGING` | `false` | Set to `true` for TypeORM SQL trace |

## API endpoints

All endpoints are under `/v1`. JSON request/response.

### Balances

| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/employees/:employeeId/balances` | List all balances for an employee (across locations + leave types) |
| `GET` | `/v1/balances/:balanceId` | Fetch a single balance (with `displayDays`, `stalenessSeconds`) |
| `POST` | `/v1/balances/:balanceId/refresh` | Force HCM real-time read-back. Rate-limited 1/min per balance. |

### Time-off requests

| Method | Path | Description |
|---|---|---|
| `POST` | `/v1/requests` | Create a request. **Requires `Idempotency-Key` header.** Returns 202 + `{ requestId, status: PENDING }`. Outbox dispatches to HCM async. |
| `GET` | `/v1/requests/:id` | Fetch one request (poll until `CONFIRMED` / `REJECTED` / `FAILED`) |
| `GET` | `/v1/employees/:employeeId/requests` | List with `status`, `from`, `to`, `limit`, `cursor` filters |
| `POST` | `/v1/requests/:id/cancel` | Cancel. PENDING → local cancel; SUBMITTED/CONFIRMED → enqueue HCM cancel |

### HCM-facing

| Method | Path | Description |
|---|---|---|
| `POST` | `/v1/hcm/batch-balances` | HCM posts the full balance corpus → triggers reconciliation run |

### Admin / operational

| Method | Path | Description |
|---|---|---|
| `GET` | `/v1/admin/reconciliation/runs` | List recent reconciliation runs |
| `GET` | `/v1/admin/reconciliation/runs/:id` | Run detail + per-row discrepancies + classifications |
| `POST` | `/v1/admin/discrepancies/:id/resolve` | Apply a resolution policy |
| `GET` | `/v1/health` | Liveness |
| `GET` | `/v1/ready` | Readiness (DB ping) |

### Sample request

```bash
curl -X POST http://localhost:3000/v1/requests \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: 0a4e-1234' \
  -d '{
    "employeeId": "emp-42",
    "locationId": "US-NY",
    "leaveType": "VACATION",
    "startDate": "2026-05-04",
    "endDate": "2026-05-08",
    "requestedDays": 5
  }'
```

## Design decisions

- **Transactional outbox over synchronous HCM call** ([TRD.md §10.1](TRD.md)). The HTTP request commits balance reservation + outbox row in a single SQLite transaction; a background worker drains the outbox and submits to HCM. A crash between local commit and HCM call cannot lose the call (it's persisted), and a crash before commit cannot leak partial state. Rejected: synchronous HCM-call-in-handler couples client latency to HCM and makes retries unimplementable on failure.
- **Mandatory read-back after every HCM write** ([TRD.md §7.1, §10.7](TRD.md)). HCM status codes are unreliable (200 with no-op, 500 with applied write). Every submit/cancel triggers a `getBalance(...)` read; the request is only confirmed when the read matches the expected post-state. The `MockHcmAdapter` supports the full lying-status matrix to test this.
- **Pending-days reservation, not eager debit** ([TRD.md §6.2](TRD.md)). Local `availableDays` only changes on HCM-confirmed read-back. The displayed value is `availableDays - pendingDays`. This isolation means a rejected request never temporarily under-counts, and reconciliation can attribute drift to ReadyOn vs. HCM with the append-only `balance_ledger`.
- **HCM is always SoT, auto-adopt with classification** ([TRD.md §7.3, §10.3](TRD.md)). The reconciliation classifier distinguishes `EXTERNAL_HCM_MUTATION` (anniversary, HR adjust — no alert) from `LOST_READYON_WRITE` (we confirmed, HCM disagrees — P1). Both auto-adopt the HCM value, but the lost-write classification triggers an investigation. Rejected: ReadyOn-as-SoT (would require re-implementing accrual policy, regulator-facing).

## Production checklist

This implementation runs on SQLite for development simplicity. Before production:

- Migrate persistence to **Postgres** (TypeORM keeps schema portable). SQLite single-writer bottlenecks the outbox under load.
- Replace the polling outbox with **NOTIFY/LISTEN** or Redis Streams.
- Swap `MockHcmAdapter` for a real `WorkdayAdapter` / `SAPAdapter`. Adapters must pass the conformance suite (TRD §9.3).
- Remove the in-process `runExclusive` mutex on `RequestsService.create` — that's a SQLite single-connection workaround. Postgres row-level locks + `@VersionColumn` cover the same ground.
- Add JWT auth guards to `/v1/*` and mTLS + signed-payload auth to `/v1/hcm/batch-balances`.
- Wire metrics (Prometheus / OTel) per the SLOs in TRD §2.4.

## License

Internal — ReadyOn / Hubizness.
