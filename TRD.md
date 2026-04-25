# Time-Off Microservice — Technical Requirements Document

**Project:** ReadyOn Time-Off Microservice
**Status:** Draft v1.0
**Owner:** Platform Engineering
**Last updated:** 2026-04-25

---

## 1. Executive Summary

The Time-Off Microservice is the ReadyOn-side authority for orchestrating employee time-off requests against external HCM systems (Workday, SAP SuccessFactors, BambooHR, etc.). It must reconcile two uncomfortable facts:

1. **The HCM is the Source of Truth (SoT) for balances** — ReadyOn does not own balance arithmetic. Anniversaries, accruals, year-end resets, manual HR adjustments, and policy changes happen inside the HCM and are invisible to ReadyOn until observed.
2. **ReadyOn must still serve a low-latency, transactional UX** — employees expect to see their balance in <500 ms, submit a request, and have it reflected immediately, even though every request is fundamentally a dual-write across two systems we do not equally control.

This document specifies a service built on **NestJS + TypeScript**, persisted in **SQLite via TypeORM**, tested with **Jest**, that treats HCM as the eventual SoT while keeping a *trusted local cache with reconciliation guarantees*. The design centers on:

- A **command/event log** (outbox pattern) that decouples user requests from HCM calls.
- A **versioned balance projection** that records the lineage of every balance change (HCM-originated vs. ReadyOn-originated).
- **Idempotency keys** end-to-end to survive retries and HCM's unreliable error responses.
- **Drift detection via batch reconciliation** that explicitly distinguishes "HCM mutated externally" from "ReadyOn lost a write."
- **Optimistic concurrency** at the row level to eliminate naive race conditions on the same balance.

The service is opinionated: we **do not** treat ReadyOn's local balance as authoritative, we **do not** swallow HCM errors silently, and we **do not** allow time-off approvals to commit on HCM-write success alone — they require a *confirmed read-back* or a reconciliation cycle.

---

## 2. Problem Statement and Challenges

### 2.1 Domain summary

- An **employee** has zero or more **balances**, one per (employee, location, leave-type) tuple. Locations matter because legal entitlements differ per jurisdiction.
- A **time-off request** consumes a balance: `balance_after = balance_before - requested_days` for the affected leave type.
- The **HCM owns balance arithmetic.** ReadyOn submits "subtract 3 days from Vacation for empId=42 at locId=US-NY" and the HCM applies it (or doesn't).
- The **HCM also mutates balances independently** of ReadyOn — anniversaries grant accruals, fiscal year boundaries reset balances, HR adjusts manually.

### 2.2 The five challenges

| # | Challenge | Why it's hard |
|---|---|---|
| **C1** | Dual-write consistency between ReadyOn and HCM | No distributed transaction. A crash, network partition, or timeout between "DB write" and "HCM call" leaves the systems disagreeing. |
| **C2** | External HCM mutations outside ReadyOn control | ReadyOn's local view goes stale silently. We can't subscribe to HCM change events in the general case. |
| **C3** | Unreliable HCM error responses | HCM may return `200 OK` for a write it didn't apply, or `500` for a write it *did* apply. Status code is not a reliable success signal. |
| **C4** | Concurrent requests race | Two managers approve two overlapping requests against the same balance simultaneously; naive last-write-wins corrupts the balance. |
| **C5** | Balance drift detection and correction | Even with C1–C4 handled, drift accumulates. We need a deterministic mechanism to detect and reconcile, with a clear policy on which side wins. |

### 2.3 Non-goals

- ReadyOn does **not** compute accruals, carryovers, or policy logic. That stays in the HCM.
- ReadyOn does **not** serve as a long-term balance history store for compliance — the HCM is the system of record.
- This service is **not** a generic HCM integration layer. It is scoped to time-off only.

### 2.4 Success criteria

- p99 latency for `GET /balance` < 200 ms (served from local projection).
- p99 latency for `POST /requests` < 1.5 s (synchronous validation + async HCM submission).
- Reconciliation drift detection lag < 1 hour after batch arrival.
- Zero silent inconsistencies (every divergence between ReadyOn and HCM produces a `ReconciliationDiscrepancy` row visible to ops).
- 100% of HCM writes carry an idempotency key; replays produce no double-debit.

---

## 3. Proposed Architecture

### 3.1 High-level component diagram

```
┌─────────────────────────────────────────────────────────────────────────┐
│                              ReadyOn UI / API Gateway                    │
└──────────────────────────────────┬───────────────────────────────────────┘
                                   │ REST (JWT, employeeId)
                                   ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                       Time-Off Microservice (NestJS)                     │
│                                                                          │
│  ┌──────────────┐   ┌────────────────┐   ┌──────────────────────────┐   │
│  │  HTTP        │   │  Command       │   │  Query                   │   │
│  │  Controllers │──▶│  Handlers      │──▶│  Handlers (read models)  │   │
│  │              │   │  (validation,  │   │                          │   │
│  │              │   │   idempotency) │   │                          │   │
│  └──────────────┘   └───────┬────────┘   └────────────┬─────────────┘   │
│                             │                         │                  │
│                             ▼                         ▼                  │
│  ┌──────────────────────────────────────────────────────────────────┐   │
│  │                      Domain Layer                                │   │
│  │  Aggregates: Balance, TimeOffRequest, ReconciliationRun         │   │
│  │  Optimistic locking via @VersionColumn                          │   │
│  └────────────────────────┬─────────────────────────────────────────┘   │
│                           │                                              │
│  ┌────────────────────────▼─────────────────────────────────────────┐   │
│  │                     Persistence (TypeORM / SQLite)               │   │
│  │  ┌──────────┐ ┌──────────────┐ ┌──────────┐ ┌────────────────┐  │   │
│  │  │ balances │ │ time_off_req │ │ outbox   │ │ recon_runs     │  │   │
│  │  └──────────┘ └──────────────┘ └──────────┘ └────────────────┘  │   │
│  │  ┌──────────────────┐ ┌─────────────────┐ ┌──────────────────┐  │   │
│  │  │ balance_ledger   │ │ idempotency_keys│ │ hcm_audit_log    │  │   │
│  │  └──────────────────┘ └─────────────────┘ └──────────────────┘  │   │
│  └──────────────────────────────────────────────────────────────────┘   │
│                           ▲                                              │
│  ┌────────────────────────┴─────────────────────────────────────────┐   │
│  │                  Background Workers (BullMQ-style)               │   │
│  │  ┌────────────────┐  ┌────────────────┐  ┌────────────────────┐ │   │
│  │  │ OutboxRelay    │  │ HCMSyncWorker  │  │ ReconciliationJob  │ │   │
│  │  │ (publishes)    │  │ (read-back +   │  │ (drift detection,  │ │   │
│  │  │                │  │  retry)        │  │  scheduled +       │ │   │
│  │  │                │  │                │  │  on-batch)         │ │   │
│  │  └────────┬───────┘  └────────┬───────┘  └─────────┬──────────┘ │   │
│  └───────────┼───────────────────┼────────────────────┼────────────┘   │
└──────────────┼───────────────────┼────────────────────┼────────────────┘
               │                   │                    │
               ▼                   ▼                    ▼
       ┌─────────────────────────────────────────────────────────┐
       │                       HCM Adapter                       │
       │  Pluggable: WorkdayAdapter, SAPAdapter, MockAdapter     │
       │  - getBalance(empId, locId, leaveType)                  │
       │  - submitTimeOff(payload, idempotencyKey)               │
       │  - receiveBatch(corpus)  ◀── inbound webhook            │
       └─────────────────────────────────────────────────────────┘
                                   ▲
                                   │ HTTPS (mTLS, signed payloads)
                                   ▼
       ┌─────────────────────────────────────────────────────────┐
       │              External HCM (Workday / SAP / ...)         │
       │              (Source of Truth for balances)             │
       └─────────────────────────────────────────────────────────┘
```

### 3.2 Request lifecycle (happy path, `POST /requests`)

```
Client                Controller         CommandHandler       DB              Outbox          Worker          HCM
  │                       │                    │              │                  │              │              │
  │  POST /requests ─────▶│                    │              │                  │              │              │
  │  Idempotency-Key: K   │                    │              │                  │              │              │
  │                       │                    │              │                  │              │              │
  │                       │  validate ────────▶│              │                  │              │              │
  │                       │                    │  BEGIN TX    │                  │              │              │
  │                       │                    │  load Balance (with version) ──▶│              │              │
  │                       │                    │  domain check (sufficient)      │              │              │
  │                       │                    │  insert TimeOffRequest (PENDING)│              │              │
  │                       │                    │  decrement local Balance        │              │              │
  │                       │                    │  insert balance_ledger row      │              │              │
  │                       │                    │  insert outbox row (HCM_SUBMIT) │              │              │
  │                       │                    │  COMMIT ─────│                  │              │              │
  │  202 Accepted ◀───────│  request_id, status=PENDING       │                  │              │              │
  │                       │                    │              │                  │              │              │
  │                                                                              │   poll ─────▶│              │
  │                                                                              │              │  POST ──────▶│
  │                                                                              │              │              │
  │                                                                              │              │◀── 200 OK ───│
  │                                                                              │              │              │
  │                                                                              │              │  GET balance read-back
  │                                                                              │              │── verify ───▶│
  │                                                                              │              │◀────────────│
  │                                                                              │              │  update     │
  │                                                                              │              │  request    │
  │                                                                              │              │  status=    │
  │                                                                              │              │  CONFIRMED  │
```

### 3.3 Architectural choices and rationale

- **Outbox pattern (not direct HCM call from the request handler).** The HTTP request commits a single local DB transaction that includes both the domain mutation *and* the intent to call HCM. A worker drains the outbox. This makes C1 (dual-write) tractable: a crash after commit cannot lose the HCM call, and a crash before commit cannot leak a partial state.
- **Read-back verification (not write-and-trust).** Because of C3 (unreliable error responses), every HCM mutation is followed by a read of the same balance. The request is only marked `CONFIRMED` when the read confirms the post-state. This cost is acceptable because reads are cheap and most HCM APIs distinguish read from write rate limits.
- **Append-only `balance_ledger`.** Every change to a local balance — whether ReadyOn-originated or HCM-batch-originated — is recorded as a ledger row with a source and reason. The current balance is a projection. This makes drift forensically traceable instead of a mystery.
- **CQRS-lite.** Commands go through validation + domain rules. Queries (`GET /balance`) hit a denormalized read model with no domain logic. Keeps `GET` cheap and unaffected by lock contention from concurrent commands.
- **Pluggable HCM adapter.** A single `HCMAdapter` interface; concrete implementations per vendor. Supports the `MockAdapter` used in tests and dev. No vendor-specific code leaks into the domain.

---

## 4. Data Models

All tables persisted via TypeORM in SQLite. Schema is portable to Postgres (target for production); SQLite is used for development, single-instance deployments, and integration tests.

### 4.1 `balances`

The local projection of HCM balance state.

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT (UUID) | PK |
| `employee_id` | TEXT | FK to upstream employee directory |
| `location_id` | TEXT | jurisdiction/legal entity |
| `leave_type` | TEXT | `VACATION`, `SICK`, `PERSONAL`, ... |
| `available_days` | REAL | the projection (HCM may use fractional days) |
| `pending_days` | REAL | days reserved by PENDING requests, not yet HCM-confirmed |
| `hcm_observed_at` | DATETIME | last time we trusted HCM for this row |
| `hcm_observed_value` | REAL | what HCM said at `hcm_observed_at` |
| `version` | INTEGER | `@VersionColumn` for optimistic locking |
| `created_at`, `updated_at` | DATETIME | |

- Unique index: `(employee_id, location_id, leave_type)`.
- `available_days - pending_days` is what we display to the user.

### 4.2 `time_off_requests`

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT (UUID) | PK |
| `employee_id` | TEXT | |
| `location_id` | TEXT | |
| `leave_type` | TEXT | |
| `start_date` | DATE | |
| `end_date` | DATE | |
| `requested_days` | REAL | |
| `status` | TEXT | `PENDING` \| `SUBMITTED` \| `CONFIRMED` \| `REJECTED` \| `FAILED` \| `CANCELLED` |
| `idempotency_key` | TEXT | client-supplied; unique |
| `hcm_reference_id` | TEXT NULL | the ID HCM assigned, if any |
| `failure_reason` | TEXT NULL | populated on `FAILED` / `REJECTED` |
| `submitted_at`, `confirmed_at` | DATETIME NULL | |
| `created_at`, `updated_at` | DATETIME | |

- Unique index on `idempotency_key`.
- Index on `(employee_id, status)` for the user's active requests view.

### 4.3 `balance_ledger`

Append-only. The audit trail and the source for the projection.

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT (UUID) | PK |
| `balance_id` | TEXT | FK |
| `delta` | REAL | signed; negative for consumption, positive for accrual/credit |
| `source` | TEXT | `READYON_REQUEST` \| `HCM_BATCH` \| `HCM_REALTIME` \| `RECONCILIATION_ADJUSTMENT` \| `MANUAL_OPS` |
| `reason_code` | TEXT | machine-readable reason |
| `correlation_id` | TEXT | links to request_id, batch_id, or recon_run_id |
| `pre_value` | REAL | balance before |
| `post_value` | REAL | balance after |
| `recorded_at` | DATETIME | |

- Index on `(balance_id, recorded_at)`.
- **No updates, no deletes.** Corrections are new ledger rows, not edits.

### 4.4 `outbox`

The transactional outbox for HCM commands.

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT (UUID) | PK |
| `aggregate_type` | TEXT | `TimeOffRequest` |
| `aggregate_id` | TEXT | |
| `event_type` | TEXT | `HCM_SUBMIT_REQUEST` \| `HCM_CANCEL_REQUEST` \| `HCM_VERIFY_BALANCE` |
| `payload` | TEXT (JSON) | |
| `idempotency_key` | TEXT | passed to HCM |
| `status` | TEXT | `PENDING` \| `IN_FLIGHT` \| `DONE` \| `FAILED_RETRYABLE` \| `FAILED_TERMINAL` |
| `attempts` | INTEGER | |
| `next_attempt_at` | DATETIME | |
| `last_error` | TEXT NULL | |
| `created_at`, `updated_at` | DATETIME | |

- Index on `(status, next_attempt_at)` for the worker poll.

### 4.5 `idempotency_keys`

| Column | Type | Notes |
|---|---|---|
| `key` | TEXT | PK; client-supplied |
| `request_hash` | TEXT | SHA-256 of canonical request body |
| `response_status` | INTEGER | cached HTTP status |
| `response_body` | TEXT | cached body |
| `created_at` | DATETIME | TTL-eligible after 24h |

### 4.6 `reconciliation_runs` and `reconciliation_discrepancies`

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT | PK |
| `kind` | TEXT | `BATCH_INGEST` \| `SCHEDULED_SAMPLE` \| `ON_DEMAND` |
| `started_at`, `finished_at` | DATETIME | |
| `rows_compared` | INTEGER | |
| `discrepancies_found` | INTEGER | |
| `status` | TEXT | `RUNNING` \| `COMPLETED` \| `FAILED` |

`reconciliation_discrepancies`:

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT | PK |
| `run_id` | TEXT | FK |
| `balance_id` | TEXT | FK |
| `local_value` | REAL | |
| `hcm_value` | REAL | |
| `delta` | REAL | `hcm_value - local_value` |
| `classification` | TEXT | `EXTERNAL_HCM_MUTATION` \| `LOST_READYON_WRITE` \| `IN_FLIGHT` \| `UNKNOWN` |
| `resolution` | TEXT | `AUTO_ADOPT_HCM` \| `MANUAL_REVIEW` \| `RESUBMIT` |
| `resolved_at` | DATETIME NULL | |

### 4.7 `hcm_audit_log`

Every byte sent to and received from HCM. Mandatory for incident forensics given C3.

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT | PK |
| `direction` | TEXT | `OUTBOUND` \| `INBOUND` |
| `endpoint` | TEXT | |
| `request_body`, `response_body` | TEXT | |
| `status_code` | INTEGER NULL | |
| `latency_ms` | INTEGER NULL | |
| `correlation_id` | TEXT | |
| `created_at` | DATETIME | |

---

## 5. API Endpoints

All endpoints are versioned under `/v1`. JSON bodies. Auth via JWT bearer (claims include `employeeId`, roles). All non-idempotent endpoints accept an `Idempotency-Key` header.

### 5.1 Balances

#### `GET /v1/employees/:employeeId/balances`

Returns all balances for the employee across locations and leave types.

**Response 200**

```json
{
  "employeeId": "emp-42",
  "balances": [
    {
      "balanceId": "bal-abc",
      "locationId": "US-NY",
      "leaveType": "VACATION",
      "availableDays": 17.5,
      "pendingDays": 3.0,
      "displayDays": 14.5,
      "hcmObservedAt": "2026-04-25T08:00:00Z",
      "stalenessSeconds": 7200
    }
  ]
}
```

#### `GET /v1/balances/:balanceId`

Single balance fetch.

#### `POST /v1/balances/:balanceId/refresh`

Forces a real-time HCM read-back and updates the local projection. Rate-limited per (employee, leaveType) at 1/min.

**Response 200** — refreshed balance.
**Response 429** — rate limited; `Retry-After` header set.

### 5.2 Time-Off Requests

#### `POST /v1/requests`

```http
POST /v1/requests
Idempotency-Key: 0a4e...
Content-Type: application/json

{
  "employeeId": "emp-42",
  "locationId": "US-NY",
  "leaveType": "VACATION",
  "startDate": "2026-05-04",
  "endDate": "2026-05-08",
  "requestedDays": 5
}
```

**Response 202 Accepted**

```json
{
  "requestId": "req-xyz",
  "status": "PENDING",
  "balanceAfterEstimate": 12.5,
  "_links": { "self": "/v1/requests/req-xyz" }
}
```

**Response 409 Conflict** — insufficient balance, overlapping request, or balance version mismatch.
**Response 422** — validation error.

#### `GET /v1/requests/:requestId`

Returns the request with current `status`, `hcmReferenceId`, and `failureReason` if any.

#### `GET /v1/employees/:employeeId/requests?status=PENDING&from=...&to=...`

List with filters and pagination (`limit`, `cursor`).

#### `POST /v1/requests/:requestId/cancel`

Cancels a request. Behavior depends on current status:
- `PENDING` → cancel locally, remove outbox row, release `pending_days`.
- `SUBMITTED` / `CONFIRMED` → enqueue `HCM_CANCEL_REQUEST`, do not release `pending_days` until HCM confirms.

### 5.3 HCM-facing endpoints

#### `POST /v1/hcm/batch-balances`

Receives the full corpus of balances from HCM. Authenticated via mTLS + signed payload header. Triggers a `BATCH_INGEST` reconciliation run.

```json
{
  "batchId": "hcm-batch-2026-04-25",
  "generatedAt": "2026-04-25T03:00:00Z",
  "balances": [
    {
      "employeeId": "emp-42",
      "locationId": "US-NY",
      "leaveType": "VACATION",
      "availableDays": 17.5,
      "asOf": "2026-04-25T03:00:00Z"
    }
  ]
}
```

**Response 202** — accepted; returns `runId`.

#### `POST /v1/hcm/balance-update` *(optional, if HCM supports webhooks)*

Real-time push for single balance changes initiated outside ReadyOn (anniversary, manual HR adjustment).

### 5.4 Operational endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/health` | liveness |
| `GET` | `/v1/ready` | readiness (DB + HCM adapter health) |
| `GET` | `/v1/admin/reconciliation/runs` | list runs |
| `GET` | `/v1/admin/reconciliation/runs/:id` | run detail incl. discrepancies |
| `POST` | `/v1/admin/reconciliation/runs` | trigger on-demand reconciliation |
| `POST` | `/v1/admin/discrepancies/:id/resolve` | apply a resolution policy |

---

## 6. Balance Integrity Strategy

### 6.1 Three pillars

1. **The local balance is a cache, not the truth.** Every read serves `available_days`, but every read also exposes `hcmObservedAt` so the caller (and ops dashboards) can see staleness. The UI may choose to warn at >24h.
2. **Reservations, not deductions, until HCM confirms.** When a request is created, we increment `pending_days` and we do NOT decrement `available_days`. `available_days` only changes when HCM confirms (real-time read-back) or when an HCM batch tells us so. The displayed value is `available_days - pending_days`. This separation is what makes drift attributable.
3. **Optimistic concurrency on every mutation.** `balances` carries `@VersionColumn`. Every command reads-modifies-writes inside a single TypeORM transaction; on version conflict we retry up to 3 times with jitter, then fail with `409`.

### 6.2 The ledger invariant

For any balance:

```
available_days  ==  hcm_observed_value  +  Σ (delta where source ∈ {HCM_REALTIME, HCM_BATCH, RECONCILIATION_ADJUSTMENT}
                                                  AND recorded_at > hcm_observed_at)
                                          +  Σ (delta where source = READYON_REQUEST AND CONFIRMED)
```

The reconciliation job verifies this invariant on a scheduled basis. A violation is itself a P1 alert.

### 6.3 Concurrency (C4)

Two scenarios:

- **Same balance, two concurrent requests.** Both transactions read version=N. The first commits at version=N+1; the second's commit fails the version check and retries. On retry, the second sees the updated `pending_days` and either passes (still sufficient) or returns `409 Conflict` (now insufficient).
- **Same request, retried by client (via `Idempotency-Key`).** The first call commits the request and caches the response. The second call hits the `idempotency_keys` table, replays the cached response, and never reaches the domain layer.

### 6.4 Pending-days accounting

`pending_days` is incremented on `POST /requests` and decremented when the request reaches a terminal state:
- `CONFIRMED` → decrement `pending_days`, decrement `available_days` by the same amount, ledger row with `source=READYON_REQUEST`.
- `REJECTED` / `FAILED` / `CANCELLED` (pre-submit) → decrement `pending_days`, no change to `available_days`.

This pattern ensures the displayed balance never temporarily under-counts a request that ends up rejected.

---

## 7. HCM Sync Strategy

### 7.1 Real-time path (per-request)

Triggered by:
- `POST /requests` → outbox emits `HCM_SUBMIT_REQUEST`.
- `POST /balances/:id/refresh` → outbox emits `HCM_VERIFY_BALANCE`.
- Cancel of `SUBMITTED`/`CONFIRMED` requests → `HCM_CANCEL_REQUEST`.

The `HCMSyncWorker`:

1. Polls `outbox` for `PENDING` rows where `next_attempt_at <= now()`. Marks them `IN_FLIGHT` with a row lock.
2. Calls the HCM adapter with the supplied idempotency key.
3. **Always performs a read-back** of the affected balance immediately after a write attempt. This is the answer to C3 (unreliable error responses):

   | HCM write response | Read-back shows expected post-state | Action |
   |---|---|---|
   | 2xx | yes | mark `DONE`, request → `CONFIRMED`, ledger row recorded |
   | 2xx | no | mark `FAILED_RETRYABLE` (HCM lied or eventual consistency); retry with same idempotency key |
   | 5xx / timeout | yes | mark `DONE` (write actually applied) |
   | 5xx / timeout | no | mark `FAILED_RETRYABLE`, retry with same idempotency key |
   | 4xx (validation) | n/a | mark `FAILED_TERMINAL`, request → `REJECTED`, surface `failure_reason` |

4. Retries use exponential backoff with jitter: 1s, 4s, 16s, 1m, 5m, 30m, capped. Max 12 attempts, ~6h horizon. Then `FAILED_TERMINAL` and an ops alert.
5. Every interaction is recorded in `hcm_audit_log` regardless of outcome.

### 7.2 Batch path (HCM → ReadyOn corpus)

The HCM POSTs the full corpus periodically (typically nightly). Receiving:

1. Persist payload as `BATCH_INGEST` reconciliation run.
2. Stream rows; for each `(employeeId, locationId, leaveType)`:
   - Compute `delta = hcm.availableDays - local.available_days`.
   - If `|delta| < epsilon` (default `0.001` to handle FP noise) → no-op, advance `hcm_observed_at`.
   - Else → record `reconciliation_discrepancies` row, classify (see 7.3), apply resolution.
3. Mark balances absent from the batch as `STALE` and alert (HCM may have removed them — possible employee termination).
4. Balances present in ReadyOn but absent from batch corpus also produce discrepancies.

### 7.3 Discrepancy classification (C5)

For each discrepancy at time `T_batch`, we examine ledger rows since the previous `hcm_observed_at`:

| Local recent activity | Δ direction | Classification |
|---|---|---|
| No `READYON_REQUEST` ledger rows | any | `EXTERNAL_HCM_MUTATION` (anniversary, HR adjust) |
| `READYON_REQUEST` rows summing to exactly Δ | matches | `IN_FLIGHT` (batch raced our outbox) |
| `READYON_REQUEST` confirmed but Δ > local accounted | larger | `EXTERNAL_HCM_MUTATION` (HCM also did something) |
| `READYON_REQUEST` confirmed but Δ < local accounted | smaller | `LOST_READYON_WRITE` (P1 — we thought we wrote it, HCM disagrees) |
| No batch row for an existing local balance | n/a | `UNKNOWN` (escalate) |

### 7.4 Resolution policy

**HCM is SoT. We adopt HCM's value, always, but we also classify so that ops can investigate the *cause*.**

- `EXTERNAL_HCM_MUTATION` → `AUTO_ADOPT_HCM`. Ledger row `source=HCM_BATCH`, `reason_code=external_mutation_adopted`. No alert.
- `IN_FLIGHT` → wait one more reconciliation cycle. If still discrepant, reclassify.
- `LOST_READYON_WRITE` → `AUTO_ADOPT_HCM` *and* P1 alert. We resync, but the underlying bug needs investigation. Audit log + outbox history attached to the alert.
- `UNKNOWN` → `MANUAL_REVIEW`. Surface in admin UI; do not auto-adopt.

### 7.5 Defensive-read sampling

Even between batches, a low-volume scheduled job (`SCHEDULED_SAMPLE`) picks 1% of balances/hour and reads them from HCM real-time. This catches drift early without flooding the HCM API.

---

## 8. Error Handling

### 8.1 Layered error model

NestJS exception filters map domain exceptions to HTTP responses. Domain exceptions are explicit classes:

```ts
class InsufficientBalanceError extends DomainError { /* 409 */ }
class OverlappingRequestError extends DomainError { /* 409 */ }
class BalanceVersionConflictError extends DomainError { /* 409 — retryable */ }
class HCMUnavailableError extends InfrastructureError { /* 503 */ }
class HCMRejectedError extends DomainError { /* 422 — terminal */ }
class IdempotencyMismatchError extends DomainError { /* 409 */ }
```

### 8.2 Error response shape

```json
{
  "error": {
    "code": "INSUFFICIENT_BALANCE",
    "message": "Requested 5 days, only 3 available.",
    "correlationId": "01HZ...",
    "details": { "available": 3, "requested": 5 }
  }
}
```

`code` is stable and machine-parseable. `message` is human-readable but not localized at this layer.

### 8.3 HCM error handling specifics (C3)

- **Never trust status code alone.** All HCM writes followed by a read-back as in §7.1.
- **Never log secrets.** Authorization headers redacted in `hcm_audit_log`.
- **Timeouts are not failures.** A timeout is treated as "unknown outcome" and triggers a read-back-then-retry cycle.
- **Idempotency keys are mandatory.** Generated as `req-{uuid}-attempt-0` for the first attempt, reused across retries. The HCM adapter contract requires the vendor implementation to surface "duplicate key, original outcome was X" responses where the vendor supports it.
- **Error budgets.** If `>5%` of HCM calls fail in a 5-minute window, we open a circuit breaker on writes (reads still allowed) and surface a banner-level system status. Ops paged.

### 8.4 Client retry guidance

- 5xx and 429 → retry with backoff (`Retry-After` honored).
- 409 with `code=BALANCE_VERSION_CONFLICT` → safe to retry (we already retry internally; this surfaces only after exhausting internal retries).
- 409 with `code=INSUFFICIENT_BALANCE` → do not retry; show error.
- All retries must reuse the same `Idempotency-Key`.

---

## 9. Test Strategy

Test pyramid implemented with **Jest** (+ `@nestjs/testing`, `supertest`).

### 9.1 Unit tests (broad)

- **Domain aggregates.** `Balance.reserve()`, `Balance.confirm()`, `Balance.release()`, ledger invariant. Pure, no DB. Target: 100% branch coverage on domain code.
- **Discrepancy classifier.** Table-driven tests for every row in §7.3. Inputs are synthesized ledger histories.
- **HCM response interpreter.** Table-driven tests for the §7.1 matrix (status × read-back).
- **Idempotency cache.** Hash collision, request-body change with same key (must `409`), TTL eviction.

### 9.2 Integration tests (DB)

Run against an in-memory SQLite instance per test. TypeORM migrations applied at suite start.

- **Transactional outbox.** Crash injection between domain commit and outbox dispatch — verify the worker eventually drains. Crash mid-dispatch — verify retry uses the same idempotency key.
- **Optimistic locking.** Two concurrent commands on the same balance — verify exactly one succeeds, the other retries cleanly.
- **Ledger invariant.** Property-based test (fast-check): generate a sequence of random commands and HCM events; verify the invariant in §6.2 holds at every step.
- **Reconciliation classifier on real DB state.** Build fixtures that reproduce each classification path.

### 9.3 Adapter contract tests

The `HCMAdapter` interface ships with a **conformance test suite** that every concrete adapter must pass (Workday, SAP, Mock). Tests cover:
- Idempotency-key replay returns the original outcome.
- Read-back after write reflects the write.
- Read-back after a 5xx may or may not reflect the write — both must be tolerated.

### 9.4 End-to-end / scenario tests

Scenarios run against the full NestJS app + a `MockHCMAdapter` that can be programmed to misbehave:

| Scenario | What we assert |
|---|---|
| Happy path request → confirmation | request `CONFIRMED`, balance debited, ledger correct |
| HCM returns 200 but read-back shows no change | request retried, eventually `FAILED_TERMINAL` after attempt cap |
| HCM returns 500 but write actually applied | request reaches `CONFIRMED` after read-back |
| HCM returns 422 (validation) | request `REJECTED`, no further retries, no debit |
| Two concurrent approvals, balance only fits one | one `CONFIRMED`, one `409 INSUFFICIENT_BALANCE` |
| Batch arrives with anniversary credit | classification `EXTERNAL_HCM_MUTATION`, auto-adopted, no alert |
| Batch arrives showing a confirmed request *missing* | classification `LOST_READYON_WRITE`, P1 alert emitted |
| Idempotency replay with identical body | cached response, no second HCM call |
| Idempotency replay with different body | `409 IDEMPOTENCY_MISMATCH` |

### 9.5 Non-functional tests

- **Load test** (`k6` or `autocannon`): 1000 RPS on `GET /balance`, 100 RPS on `POST /requests`. Verify p99 budgets in §2.4.
- **Chaos**: random latency injection and packet loss in the `MockHCMAdapter`. The system must remain consistent (no double-debits, no lost requests).

### 9.6 Coverage and gates

- ≥85% line, ≥80% branch overall.
- 100% coverage on `src/domain/**` and `src/reconciliation/**`.
- Mutation testing (Stryker) on the discrepancy classifier — mutation score ≥80%.

---

## 10. Alternatives Considered

### 10.1 Synchronous HCM call inside the HTTP request (no outbox)

**Rejected.** Couples client latency to HCM latency (which is regularly multi-second on Workday). Worse, a network failure between "HCM applied write" and "we return to client" leaves the client with a 5xx and the HCM debited. C1 becomes unfixable: there is no record on our side that we asked HCM to do something, so no retry is possible.

### 10.2 Two-phase commit (2PC) across ReadyOn DB and HCM

**Rejected.** HCM vendors do not expose XA / 2PC participants. Even if they did, 2PC's blocking semantics would couple our availability to HCM's. The outbox + idempotency + read-back pattern gives us "eventually consistent with bounded staleness" which is a better fit for the actual contract HCMs offer.

### 10.3 Treat ReadyOn as the SoT, push to HCM as a side-effect

**Rejected.** Violates the business contract. The HCM is the SoT for legal, payroll, and compliance reasons (year-end resets, anniversaries, audited adjustments). Building a parallel SoT in ReadyOn means we'd reimplement accrual policy, which is regulator-facing in many jurisdictions and changes per location. Out of scope and high-risk.

### 10.4 No local balance projection — always read-through to HCM

**Rejected on UX and reliability grounds.** Every page load would block on HCM, breaching the latency budget (§2.4) and creating a hard availability dependency. HCM rate limits would be exceeded immediately at ReadyOn scale.

### 10.5 Postgres instead of SQLite

**Acknowledged but deferred.** SQLite is sufficient for development and single-tenant/single-instance deployments, and TypeORM keeps the code portable. Production multi-instance deployments must move to Postgres; SQLite's single-writer model becomes a bottleneck for the outbox poller under load. We will revisit when we deploy beyond the pilot tenants.

### 10.6 Event sourcing the entire balance aggregate

**Rejected as overkill.** The ledger gives us 90% of event-sourcing's audit benefits (full history, deterministic replay) without the overhead of event-store tooling, snapshotting, and a parallel projection pipeline. The aggregate is small and the projection trivially derivable; classical CRUD with an append-only ledger is the right size.

### 10.7 Trust HCM error responses (skip read-back)

**Rejected, this is the entire point of C3.** Every vendor has documented or observed cases of lying status codes (200 on a no-op, 500 after a successful write). The cost of a read-back per write is ~50–200 ms; the cost of a silent dual-write inconsistency is regulatory exposure. Read-back is non-negotiable.

### 10.8 Polling HCM continuously to detect external mutations

**Rejected as default behavior; partially adopted as `SCHEDULED_SAMPLE`.** Continuous full-corpus polling would saturate HCM rate limits. We rely on the batch corpus for completeness and a 1%/hour sampling job for early detection between batches. If a vendor offers a webhook (§5.3), we use it.

### 10.9 Per-aggregate distributed lock (e.g., Redis Redlock) for concurrency

**Rejected.** Optimistic concurrency via `@VersionColumn` solves C4 without an additional infrastructure dependency, and degrades gracefully (retry-then-conflict) instead of catastrophically (stale lock holder). Distributed locks would be re-introduced only if we observe pathological retry rates in production.

### 10.10 Soft-delete + edit on the `balance_ledger`

**Rejected.** The ledger's value is its immutability — it is the forensic record we use to classify discrepancies. Allowing edits would make `LOST_READYON_WRITE` indistinguishable from a malicious or buggy mutation. Corrections are *new ledger rows*, period.

---

## Appendix A — Glossary

- **HCM** — Human Capital Management system (Workday, SAP SuccessFactors, etc.).
- **SoT** — Source of Truth.
- **Outbox pattern** — transactional persistence of messages to be published, drained by a separate worker.
- **Read-back** — post-write read used to verify the write's effect, immune to lying status codes.
- **Drift** — divergence between ReadyOn's local balance and HCM's authoritative balance.
- **Reservation** — pending consumption of a balance that has not yet been confirmed by HCM.

## Appendix B — Open Questions

1. Does each target HCM expose a per-request idempotency-key contract? If not, we must implement a vendor-side dedupe shim.
2. Batch frequency and SLA per vendor — required to size `SCHEDULED_SAMPLE` rate.
3. Webhook authentication mode — mTLS preferred; if vendor offers only HMAC, we need a key rotation runbook.
4. Multi-currency / fractional-day rounding rules — defer to HCM's representation; verify epsilon in §7.2.
