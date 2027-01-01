# The Human Mosaic — Checkout centralization

Checkpoint: 2027-01-01. Branch: `checkout-centralization`, based on audited merge `cb40f28ed559292c3b712d6573f61737be88737a`.

**Manual rollout only. Do not execute against Supabase LIVE without a separate, explicit release approval.** This directory is deliberately outside an automatic migration directory and excluded from the root Vercel deployment by the root `.vercelignore` rule. No provider credentials or real participant data are included.

## Versioned SQL candidates

The first two files are byte-identical copies of the previously tested SQL. The third is a new, narrow permission-only candidate with a separate isolated QA fixture.

| File | Previously observed offline PostgreSQL QA | SHA-256 |
|---|---:|---|
| `01-record-registered-app-slot-payment.sql` | 15/15 PASS | `db2433e4a64400d5acd31bd8968d00843bd498b5ea6d70e5b72675e5c20c057d` |
| `02-checkout-reservation-identity.sql` | 15/15 PASS | `1e57aa9c4bfb44f4381d29373324b3ebf0e050da0541cd3ffb30f937b266bdf1` |
| `03-pending-paid-slots-permission.sql` | Targeted isolated ACL QA supplied separately | `9481da8819f24dfadc21ed75e129ce4e48a589d968ab9d7a9c17e1a6f7642640` |

The first script creates the service-role-only registered payment RPC. The second creates authenticated reservation and exact unregistered-reservation release RPCs. The third removes only the audited `anon` EXECUTE grant from `get_my_pending_paid_slots()`, with transactional checks preserving existing authenticated/service-role access. Existing functions, tables, constraints and historical payment rows are not replaced by these additive scripts. Each script includes its own transaction.

## Release prerequisites (pending)

1. Read-only LIVE preflight: verify current schema, function signatures/owners/grants, new function names are absent, ledger/registry/slot integrity, and no active or unresolved legacy checkout/reservation. Independently check Stripe for pending legacy checkout/payment outcomes.
2. Confirm current Production and Preview deployment configurations for both Vercel projects, including automatic deploy triggers, the production environment variable guard, exact allowed app origin and webhook destination. Verify that database source files are not exposed by the deployed website.
3. Agree an ordered migration and deployment window before any WRITE or push capable of triggering deployment. Add the SQL functions before deploying dependent code. Prevent mixed old/new checkout execution during the transition. Preserve the existing sponsor payment path and historical records.
4. After the new frontend/backend are confirmed together, audit remaining grants and legacy RPC compatibility. Do not revoke old functions prematurely; the new wrappers reuse existing reservation functions under their security-definer owner.
5. Confirm final integrity, rollback/reconciliation plan, and release approval before making the app public.

The two function-creation scripts are deliberately **not** idempotent replacement scripts: if a conflicting function already exists, stop and inspect rather than overwriting it. Do not drop a function while active checkout or payment traffic depends on it. Do not run QA fixture SQL against LIVE.
