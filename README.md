# prisma-timeout-crash-test

Minimal reproduction for a Prisma 7 bug: setting `idle_in_transaction_session_timeout` inside `prisma.$transaction(...)` can produce an unhandled rejection that escapes the user's `try/catch` and crashes the Node process. The crash is emitted from a `setTimeout`-driven task inside Prisma's client runtime (`Timeout.<anonymous>` in `@prisma/client/runtime/client.js`) that issues `ROLLBACK` on a now-dead pg connection without an awaiter.

Reproduces with `prisma@7.6.0` + `@prisma/client@7.6.0` + `@prisma/adapter-pg@7.6.0` on Node 22.

## Run

```
npm run db:up
npm install
npm test
```

## Tear down

```
npm run db:down
```

## The three-clock race

Three timers run concurrently once the transaction body starts sleeping with `idle_in_transaction_session_timeout` set:

- **pg**: Postgres terminates the backend after `idle_in_transaction_session_timeout`.
- **prisma**: `$transaction({ timeout })` schedules an async-in-`setTimeout` that fires `ROLLBACK` via the adapter.
- **sleep**: JS-side `setTimeout` inside the tx body. When it finishes, the user's awaited `tx.$executeRaw` resumes.

Whichever of `prisma` and `sleep` fires next after `pg` decides the outcome — that's why we exercise three scenarios:

| Test | Order | Behavior |
|---|---|---|
| **A** | `pg < sleep < prisma` | User wakes, next query rejects through the awaited path → caught. Tx removed from Prisma's map. Prisma's timer no-ops later. |
| **B** | `pg < prisma < sleep` | Prisma's timer fires while user is still sleeping. Rollback runs against the dead connection → adapter rejects → unhandled rejection (no awaiter) → **process crash**. |
| **C** | `prisma < pg` | Prisma's timer fires while connection is still alive → `ROLLBACK` succeeds. User wakes, next query rejects with "expired transaction" → caught. |

## Workaround

Keep `prisma_timeout < pg_idle_in_tx_timeout`. That forces ordering **C**, where Prisma's rollback runs on a live connection. Caveats: the constraint has to hold everywhere this pattern occurs; it only eliminates the `idle_in_transaction_session_timeout` trigger, not other ways the rollback could fail; you give up some of the protection a low pg timeout was buying you.

## Layout

- `test/repro-script.mjs` — subprocess that runs ONE scenario, configured by env vars (`REPRO_PG_TIMEOUT`, `REPRO_PRISMA_TIMEOUT`, `REPRO_SLEEP_MS`).
- `test/timeout.test.mjs` — `node --test` suite with one `test(...)` per scenario, spawning the subprocess and asserting outcomes. The subprocess wrapper is needed because Node's own test runner installs an unhandled-rejection handler that would otherwise swallow or mis-attribute the crash.
