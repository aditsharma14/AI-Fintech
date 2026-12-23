# Backup and restore

Purpose: bring the ledger back after data loss and prove it is still correct. Written from the drill in `backend/test/backupRestore.test.js` (decision D77).

## What is proven, and what is not

Proven by the test, on an in-memory replica set: dump, drop the whole database, set up the validator and indexes, restore, and every per-merchant balance, the journal entry count and `checkInvariants()` are identical. A dump with one journal line changed is rejected by the journal validator and loads nothing from that collection.

Not proven: a restore into Atlas or a real server, a dump taken while writes are running, and the time a large database takes. The dump here is logical (one line per document), not a point-in-time snapshot. For production use Atlas continuous backup (see `docs/OWNER-TASKS.md`) and use this tool for drills and small databases.

## Steps

1. Stop the API and the worker so nothing writes during the dump.
2. Dump: `node backend/scripts/backup.js dump ./backup-2026-12-23` (needs `MONGO_URL`). It prints the document count per collection. Keep that output.
3. After a loss, point `MONGO_URL` at a new empty database. Run `node backend/scripts/setup-db.js` so the journal validator and indexes exist first.
4. Restore: `node backend/scripts/backup.js restore ./backup-2026-12-23`. It refuses a database that already holds data. If a document fails the validator it stops and names the collection; do not edit the dump, take an older one.
5. Check: `node backend/scripts/check-ledger-invariants.js` must print `ledger invariants OK`. Compare the restore counts with the dump counts from step 2.
6. Start the worker and then the API. Gateway events missed during the outage are repaired by the poller and by reconciliation.

## Stop and ask for help if

- the restore stops with "failed validation";
- the invariant check prints any `INVARIANT VIOLATION`;
- the counts differ from the dump.
