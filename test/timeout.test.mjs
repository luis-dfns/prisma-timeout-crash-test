import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'repro-script.mjs');

// Each scenario races three clocks running concurrently inside the transaction:
//
//   pg     = idle_in_transaction_session_timeout (server kills the connection)
//   prisma = $transaction({ timeout }) — async-in-setTimeout in Prisma's runtime
//            that sends ROLLBACK via the adapter
//   sleep  = JS-side setTimeout inside the tx body; when it finishes, user code
//            resumes and hits the next tx.$executeRaw
//
// Whichever of `prisma` and `sleep` fires next after `pg` decides the outcome.
// We exercise the three possible orderings as three tests.

function runScenario({ pgTimeout, prismaTimeoutMs, sleepMs }) {
  return spawnSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      REPRO_PG_TIMEOUT: pgTimeout,
      REPRO_PRISMA_TIMEOUT: String(prismaTimeoutMs),
      REPRO_SLEEP_MS: String(sleepMs),
    },
    timeout: 30_000,
  });
}

function dumpResult(result) {
  console.log('---- subprocess stdout ----\n' + result.stdout);
  console.log('---- subprocess stderr ----\n' + result.stderr);
  console.log('---- subprocess exit code: ' + result.status + ' ----');
}

// pg(1s) < sleep(2s) < prisma(5000ms)
// User wakes before Prisma's timer fires. The next tx.$executeRaw rejects through
// the awaited path → caught. Tx is cleaned up from Prisma's internal map.
// When Prisma's timer fires later, it finds no tx and no-ops.
test('A) pg < sleep < prisma — user catches, no crash', { timeout: 20_000 }, () => {
  const result = runScenario({ pgTimeout: '1s', prismaTimeoutMs: 5000, sleepMs: 2000 });
  dumpResult(result);

  assert.strictEqual(result.status, 0, 'expected clean exit');
  assert.match(result.stdout, /TRANSACTION_THREW:/, 'user try/catch should observe the rejection');
  assert.match(result.stdout, /SCRIPT_END/, 'script should run to completion');
});

// pg(1s) < prisma(5000ms) < sleep(6000ms) — THE BUG
// Prisma's timer fires while user code is still inside the JS sleep. The transaction
// is still in Prisma's map, so the timer's async callback awaits the rollback chain.
// The pg connection is already dead → adapter rejects → the rejection has no awaiter
// (the async callback was passed to setTimeout, its returned Promise is discarded) →
// Node treats it as an unhandled error and crashes the process.
test('B) pg < prisma < sleep — prisma timer rolls back dead conn → crash', { timeout: 20_000 }, () => {
  const result = runScenario({ pgTimeout: '1s', prismaTimeoutMs: 5000, sleepMs: 6000 });
  dumpResult(result);

  assert.notStrictEqual(result.status, 0, 'subprocess should crash');
  assert.doesNotMatch(
    result.stdout,
    /TRANSACTION_THREW:|TRANSACTION_RESOLVED_WITHOUT_THROW/,
    'user try/catch should NOT observe the outcome (the bug bypasses it)',
  );
  assert.match(
    result.stderr,
    /@prisma\/(client|adapter-pg)|prisma\/client\/runtime|pg\/lib\/client\.js/,
    'crash should originate from Prisma / pg internals',
  );
});

// prisma(2000ms) < pg(6s) — recommended workaround
// Prisma's timer fires while the connection is still alive. ROLLBACK succeeds, the
// transaction is cleanly aborted. User code wakes, the next tx.$executeRaw rejects
// with a "transaction closed" error through the awaited path → caught.
test('C) prisma < pg — prisma rolls back live conn → user catches, no crash', { timeout: 20_000 }, () => {
  const result = runScenario({ pgTimeout: '6s', prismaTimeoutMs: 2000, sleepMs: 6000 });
  dumpResult(result);

  assert.strictEqual(result.status, 0, 'expected clean exit');
  assert.match(result.stdout, /TRANSACTION_THREW:/, 'user try/catch should observe the rejection');
  assert.match(result.stdout, /SCRIPT_END/, 'script should run to completion');
});
