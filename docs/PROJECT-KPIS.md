# Pure Smile project KPIs

This document distinguishes product KPIs already calculated by the application from final target values and observed results. No target, uptime, response-time result, or adoption rate is invented here. Fill the approval and measured-result columns after the team selects a measurement window and confirms access to production/staging telemetry.

## Existing product analytics

The administrator analytics RPC and dashboard calculate these groups over a selected date range, with server-side role checks:

| KPI group | Measures already represented | Source / interpretation |
|---|---|---|
| Attendance | Completed and missed visits over a resolved denominator; pre-visit cancellations are separate | `admin_kpi_analytics`; denominator is documented in migration `20261109120000_admin_kpi_analytics.sql` |
| Retention | New/returning patients, 30/90-day rebooking, waitlist conversion | Same RPC; patient identity uses linked patient record, otherwise booking phone |
| Utilization | Booked minutes divided by published doctor schedule windows | Same RPC; date-specific exceptions replace weekly hours |
| Money | Appointment-time price snapshots and audited ledger totals | Same RPC; booked value and actual ledger entries remain separate families |
| Operations | Average lead time, reschedules, busiest weekday/hour, notification outcomes | Same RPC; filters and denominator depend on the metric |

These are application measures, not proof that the current production dashboard has data or that a target was met.

## Project success KPI register

| ID | KPI | Definition | Measurement source / cadence | Target | Latest result |
|---|---|---|---|---|---|
| KPI-01 | Booking completion rate | Successfully created appointments ÷ valid booking submissions | Server booking outcomes; review per demo/release window | Set by team/supervisor | Not measured for final release |
| KPI-02 | Availability accuracy | Booking attempts correctly accepted/rejected against server slot state ÷ tested attempts | Booking integration/acceptance cases; each release | Set after agreed test scope | No final run recorded |
| KPI-03 | Price accuracy | Booking quotes matching the server-authoritative accepted total ÷ priced scenarios | Price quote and booking tests; each release | Set after agreed test scope | No final run recorded |
| KPI-04 | API response time | p50/p95 latency by endpoint under a stated environment and load | Vercel/Supabase telemetry or timed load test; per release | No approved threshold yet | No baseline supplied |
| KPI-05 | Service availability | Successful health checks ÷ scheduled health checks over a stated window | Hosting/provider monitoring; monthly and during demo readiness | No approved SLO yet | No monitoring evidence supplied |
| KPI-06 | Notification delivery rate | Provider-confirmed delivered messages ÷ eligible send attempts; queued/accepted is not delivered | Provider receipts correlated to notification records; weekly | Set with clinic/provider | No final measured result supplied |
| KPI-07 | Staff adoption | Distinct active staff users completing an agreed workflow ÷ invited active staff | Privacy-minimized application audit/auth data; monthly | Set with clinic | No baseline or user cohort supplied |
| KPI-08 | Accessibility task success | Agreed keyboard/RTL tasks completed without blocking issue ÷ tasks attempted | Recorded manual accessibility review; each release | Agree checklist/threshold | No final review result supplied |

## Measurement rules

1. Record environment, release commit, date range, sample size, filters, numerator, and denominator.
2. Agree targets with the team/supervisor before reporting pass/fail. Do not derive uptime or response time from source code or a single demo.
3. Use synthetic/test accounts for demonstrations. Do not place patient identifiers, contact details, or verification secrets in KPI exports.
4. Keep money metrics separated: booked appointment value is not collected revenue.
5. If telemetry is unavailable, report **Not measured** rather than zero or a guessed result.
