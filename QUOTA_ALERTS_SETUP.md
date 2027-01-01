# Quota Alerts Setup — Thresholds, Hysteresis, Cron & Notifications

**Date:** 2027-01-01 (updated after production cutover)
**Status:** Implemented and verified in unit tests + remote staging + local workerd cron + production. Production Worker `indtec-expo` is live on custom domains (`workers_dev:false`) with cron `*/15 * * * *`; first production cron ran `2027-01-01T18:30:18.389Z` (9 thresholds seeded, `d1_app_db_size_bytes` persisted). After setting the least-privilege `CLOUDFLARE_ANALYTICS_API_TOKEN`, production manual sync at `18:59:11.931Z`/`19:00:36.138Z` returned **`status:"ok"`** with 0 warnings, 0 transitions, 0 alerts and live metrics all normal. Production Worker has `RESEND_API_KEY`, `NOTIFICATION_FROM`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ANALYTICS_API_TOKEN` set; optional `ALERT_EMAIL_TO` / `NOTIFICATION_WEBHOOK_URL` (+ token) / `ADMIN_DASHBOARD_URL` remain owner-configurable. Staging intentionally has no Resend/analytics secrets (staging test alert recorded `missing_resend_api_key` / `not_configured`). `ADMIN_SESSION_SECRET`/`UNSUBSCRIBE_SECRET` were rotated post-cutover; old over-privileged account token revoked.

---

## 1. Alertable metrics & defaults

9 of the 10 metric cards are alertable (`r2_storage_bytes` is an informational gauge only).

| Metric key | Service | Scope | Reference budget (100% basis) | Default enabled |
|---|---|---|---|---|
| `d1_rows_read_daily` | D1 | account | 5,000,000 / day | yes |
| `d1_rows_written_daily` | D1 | account | 100,000 / day | yes |
| `d1_storage_bytes` | D1 | account | 5,000,000,000 B | yes |
| `d1_app_db_size_bytes` | D1 | app | 500,000,000 B (Free per-DB cap) | yes (live `meta.size_after`, works without analytics token) |
| `workers_requests_daily` | Workers | account | 100,000 / day | yes |
| `workers_errors_daily` | Workers | account | 100,000 (operator reference) | **no** (opt-in operational signal, not a Free quota) |
| `r2_storage_gb_month` | R2 | account | 10 GB-month | yes |
| `r2_class_a_month` | R2 | account | 1,000,000 / cycle | yes |
| `r2_class_b_month` | R2 | account | 10,000,000 / cycle | yes |

Default levels per metric: **50 / 70 / 85 / 95 / 100%** (`t50`, `t70`, `t85`, `t95`, `t100`). Levels are configurable independently per metric/service from `/admin/system-usage` (superadmin only) or `POST /api/admin/system-usage/thresholds` with body `{ thresholds: [{ metricKey, t50, t70, t85, t95, t100, enabled }] }`.

Validation (client + server, atomic):
- every level must be a finite number **1–1000**;
- levels must be **non-decreasing**: `t50 ≤ t70 ≤ t85 ≤ t95 ≤ t100` (equal allowed; decreasing → HTTP 400, nothing saved);
- non-alertable metric keys (e.g. `r2_storage_bytes`) rejected;
- unknown metric keys / empty payload rejected;
- changes persist in D1 `quota_thresholds` (`updated_by`, `updated_at`) and apply to the next manual refresh/cron.

Staging evidence: decreasing payload → 400; valid update `d1_app_db_size_bytes` t70=72/t85=86 → 200 and reflected in snapshot; restored defaults → 200 and reflected.

---

## 2. Hysteresis & deduplication state machine

Implemented in `src/lib/quota-alerts.ts` (`evaluateAlertTransition` / `buildDecisionStatements`) and verified across the full lifecycle matrix in `scripts/verify-quota.mjs`.

- **Dedupe key:** `dedupe_key = "${metricKey}:${scope}"` — one open alert row per metric+scope; no duplicate open rows.
- **Disabled metric (`enabled=false`)** → no new alert and no transitions (existing open alerts are left untouched / not auto-recovered).
- **`HYSTERESIS_PCT = 5` percentage points** (strict `<` on the recovery floor):
  - **Trigger (`triggered`)**: usage reaches/crosses the highest crossed enabled level and no unresolved alert exists → insert alert row, event, notify. If a prior alert for the same dedupe key was resolved within the last **24 h** (`RETRIGGER_WINDOW_MS`), event type is `retriggered` instead of `triggered`.
  - **Escalate (`escalated`)**: higher level crossed while an unresolved alert exists → updates the **same row in place** to the highest crossed threshold/severity, sets `status='active'`, clears acknowledgement fields, notifies once (no duplicate row).
  - **Recover (`recovered`)**: usage falls below `threshold − 5` percentage points while an unresolved alert exists and no level is crossed → marks `status='resolved'`, `resolution_status='resolved'`, `resolved_by='system'`, note includes `Auto-recovered`, notifies once.
  - **Step down (`step_down`)**: usage dropped to a lower crossed level band but is still within 5 points of the old threshold (`crossed < threshold` and `usagePct >= threshold − 5`) → records a history `note` event **without external notification** and preserves `status='acknowledged'`/acknowledged fields (updates threshold/severity only).
  - **Touch usage (`touch_usage`)**: still in the same band → updates usage fields only (counted in `alertsUpdated`, no event/notification).
- **Manual actions:**
  - `acknowledgeAlert(id, actor)` — idempotent: first ack sets `status='acknowledged'`, `acknowledged_at/by` (200, `changed:true`); repeat → 200 `changed:false`; attempting to acknowledge an already **resolved** alert → **409** (`ok:false`).
  - `resolveAlert(id, note, actor)` — **note is the 2nd argument, actor 3rd** (`resolveAlert(id, note, actor, opts)`); sets `resolved` + note/actor; repeat → 200 `changed:false`; nonexistent id → 404; resolving **never sends an external notification**.
  - Events timeline (`quota_alert_events`) records `triggered`, `retriggered`, `escalated`, `acknowledged`, `resolved`, `recovered`, `notification`, `note` with actor/message/metadata; API attaches up to 12 recent events per alert plus global latest 40 in `recentEvents`.
- **Failure safety:** a failed analytics sync (`graphql_error`, network failure, missing node) **never stores zeros and never auto-recovers alerts**; last-good snapshot + timestamps are preserved.

Verified staging lifecycle: test alert created active/unresolved → acknowledge 200 changed true → repeat 200 changed false → resolve with note 200 resolved + actor/note → repeat 200 changed false → acknowledge resolved 409 → resolve nonexistent 404.

---

## 3. Notifications & delivery

Alerts are always persisted to the dashboard. External channels are attempted **after** the single atomic D1 batch commit succeeds, with **at most 1 summary email + 1 webhook POST per sync** for all transitions in that sync.

| Channel | Required env vars (exact names) | Behavior when missing / failure |
|---|---|---|
| Dashboard | none (D1) | Always recorded; delivery summary has `dashboard.ok=true` |
| Email (Resend) | `RESEND_API_KEY` **and** `NOTIFICATION_FROM` | If key missing → `{attempted:false, reason:"missing_resend_api_key"}`; if From missing → `{attempted:false, reason:"missing_from"}` (never guesses From, never calls Resend). Optional `ALERT_EMAIL_TO` (CSV) overrides recipients; when unset and Resend key is present, recipients fall back to `admin_users` where `role IN ('admin','superadmin') AND disabled_at IS NULL` (no staff, no disabled accounts); no recipients → `no_recipients`. Timeout 8 s. |
| Webhook | `NOTIFICATION_WEBHOOK_URL` (optional `NOTIFICATION_WEBHOOK_TOKEN` sent as `Authorization: Bearer <token>`) | Missing URL → `{attempted:false, reason:"not_configured"}`; failures recorded as HTTP status/reason code. Optional `ADMIN_DASHBOARD_URL` included in message payload. Timeout 8 s. |

**Privacy/redaction:** recipient email addresses and bearer tokens are **never** stored in `delivery_json` or events — only attempted/ok/status/reason codes; error strings redact `Bearer [redacted]` and `[email redacted]`. Verified by unit test asserting fallback recipients are used for the Resend call but absent from stored `delivery_json`.

Delivery outcome shape (`QuotaAlertItem.delivery`): `{ attemptedAt, dashboard:{ok}, email:{attempted,ok,status?,reason?}, webhook:{attempted,ok,status?,reason?} }`. UI shows per-channel badges (Delivered / Failed (reason/HTTP) / Not sent with reason mapping).

**Test alert (superadmin):** `POST /api/admin/system-alerts/test` (`createTestAlert(actor)`) inserts an alert row with `alert_type='test'`, `service='Workers'`, `metric_key='test_alert'`, `dedupe_key='test_alert:account'`, logs notification event, attempts configured channels, and returns `TestAlertResult` including `alertId`, `message`, `deliveryOk`, `delivery`. Staging result (no email/webhook configured):
```json
{"ok":true,"status":200,"alertId":"qal_test_...","deliveryOk":false,
 "delivery":{"email":{"attempted":false,"ok":false,"reason":"missing_resend_api_key"},
             "webhook":{"attempted":false,"ok":false,"reason":"not_configured"}},
 "message":"Test alert saved to the dashboard. No external channel delivered — check email/webhook reason codes below and set RESEND_API_KEY + NOTIFICATION_FROM (+ ALERT_EMAIL_TO) or NOTIFICATION_WEBHOOK_URL."}
```

---

## 4. Cron & manual checking

- **Production only:** `wrangler.jsonc` `env.production.triggers.crons = ["*/15 * * * *"]` — **1 Cron Trigger**. Account limit 5/account; `movox-admin-api` uses 3 → 2 free; this uses 1. **Staging `crons: []`** (enabled only for explicit temporary tests; not needed for local validation).
- **Handler (`worker.ts`):**
  ```ts
  ctx.waitUntil(
    runQuotaChecks(env, { force: false, trigger: "cron", cronExpression: event.cron })
      .catch((err) => console.error("[cron] quota check failed:", ...))
  );
  ```
  Never throws. Runs outside OpenNext's request ALS; reads `env.X` first and `process.env.X` fallback; uses only `env.DB` + `fetch`. Cron wall-clock limit 15 min, `waitUntil` grace 30 s; a sync takes ~2–3 s live.
- **TTL guard:** `force: false` runs skip if last attempt <60 s ago; 15-min cron is far above TTL.
- **Manual refresh:** `POST /api/admin/system-usage/refresh` requires admin role, same-origin, rate limit 6/min per admin+IP, calls `runQuotaChecks(env, { force: true, trigger: "manual" })`. Returns HTTP 200 with operational result (including `not_configured`/`graphql_error` messages for UI toast); 503 only when D1 binding is missing.
- **Local verification:** `wrangler dev --env staging --local --test-scheduled` + `GET /__scheduled?cron=*+*+*+*+*` → 200 `"Ran scheduled event"`; local D1 recorded fresh `last_attempt_at` 13 ms after trigger, `status='not_configured'`, and `d1_app_db_size_bytes` row 483,328 B / 500,000,000 B quota.

---

## 5. Admin alerts UI (`/admin/system-alerts`)

- Summary pills: Unresolved / Active (unacknowledged) / Acknowledged / Resolved (click to filter).
- Filters: Status (`unresolved` default / `active` / `acknowledged` / `resolved` / `all`), Service (`D1|Workers|R2|all`), Alert type (`quota_threshold|worker_errors|test|all`), page size 10/25/50, pagination; URL query params (`?status=&service=&alertType=`) hydrated server-side for initial render and updated via `history.replaceState` on filter change; no polling.
- Alert cards: service/type/severity badges, status (`active`/`acknowledged`/`resolved`), resolution status, title/message, usage at trigger/update, reference quota, usage %, crossed level, metric label/key/scope, first/last triggered timestamps (UTC), acknowledged by/at, resolved by/at + note, per-channel delivery badges, Acknowledge button (disabled when resolved/acknowledged), inline Resolve form with optional note, expandable event timeline (up to 12 events) with event-type badges/timestamps/actors, and sidebar "Recent alert activity" (latest 40 events across all alerts).
- Superadmin header button `Send test alert`; non-superadmin has no button (server prop `isSuperadmin:false`; API 403).
- New alerts appear on next user refresh/filter action; the 15-min cron runs server-side without any browser open.

---

## 6. Threshold tuning & operational guidance

- Keep `d1_app_db_size_bytes` and `d1_rows_written_daily` alert-enabled — those are the hard Free caps (500 MB/DB, 100k writes/day reset 00:00 UTC) that block writes when exceeded.
- `workers_requests_daily` uses account-wide 100k/day Free-equivalent budget; on this shared account `16,552` (16.55%) was mostly pre-existing Workers. If account noise causes churn, raise thresholds/turn off per-metric rather than ignoring alerts.
- Enable `workers_errors_daily` only when you want operational error-count alerts (compared against the 100,000 reference count; not a Free quota).
- `r2_storage_gb_month` compares run-rate rounded GB-months against 10 GB-month; a single 358 MB peak day rounds to 1 GB-month, still far below the 10 GB floor. R2 overage is billed (not blocked) if the account exceeds Free, so alert early (50/70/85%).
- Escalation updates the same row and notifies once; acknowledgement clears only on escalation; recovery requires dropping 5 percentage points below the alert threshold; resolved alerts retrigger after 24 h as `retriggered` if crossed again.
- During maintenance windows / incident response: acknowledge alerts to record ownership; resolve with a note when manually handled; failed syncs never auto-resolve open alerts.

---

## 7. Owner setup checklist (secrets via Cloudflare only — never in chat or git)

1. `CLOUDFLARE_ANALYTICS_API_TOKEN` (Account → Account Analytics → Read) + `CLOUDFLARE_ACCOUNT_ID` on the Worker (required for quota sync/alerts beyond live app DB size).
2. Optional email alerts: `RESEND_API_KEY` + `NOTIFICATION_FROM` (verified sender domain required by Resend); optional `ALERT_EMAIL_TO`; optional `ADMIN_DASHBOARD_URL`.
3. Optional webhook: `NOTIFICATION_WEBHOOK_URL`; if your endpoint needs auth, `NOTIFICATION_WEBHOOK_TOKEN` (sent as Bearer; redacted from logs).
4. Production-only: `wrangler.jsonc` `env.production` cron `*/15 * * * *` (1 of 2 free slots) and `QUOTA_APP_D1_IDS`/`QUOTA_APP_SCRIPTS`/`QUOTA_APP_BUCKETS` set to production resources; `QUOTA_BILLING_CYCLE_DAY` if R2 billing cycle differs from the 1st.
5. After deploy: open `/admin/system-usage` as superadmin → Refresh from Cloudflare → confirm `sync.status="ok"`; then `/admin/system-alerts` → Send test alert → confirm dashboard row/events and expected delivery badges (email/webhook only if configured). Staging currently has no email/webhook/analytics secrets by design.
6. Rotate previously exposed secrets before enabling notifications in production.

---

## 8. Verification evidence summary

- **Unit/contract tests (`npm run verify:quota`): 16/16 PASS**, including full hysteresis matrix (trigger → dedupe → band hold → recover below 45% → retrigger <24 h → escalate/ack reopen → step-down no-notify → idempotent resolve), threshold validation/atomic rejection, opt-in `workers_errors` support, failure modes (HTTP 500, GraphQL errors, missing node, network throw) never throwing/preserving last-good/never false-recovering/redacting secrets, recipient fallback privacy, injected atomic batch failure (0 partial commits, 0 outbound; after heal 9 seeds commit), sequential `.run()` fallback honesty.
- **Remote staging:** test alert created + delivery reasons recorded; ack/resolve lifecycle/idempotency/409/404; filter/pagination/injection-safe queries; rate limit 6×200+2×429; staff 403/admin 403 on superadmin-only endpoints; public host 404; maintenance coexistence verified.
- **Local workerd cron:** scheduled handler executed and persisted status + app DB size.
