// Subprocess that runs ONE scenario of the SET LOCAL idle_in_transaction_session_timeout
// interaction with prisma.$transaction. Configuration via env vars:
//
//   REPRO_PG_TIMEOUT      pg idle_in_transaction_session_timeout, e.g. "1s", "6s"
//   REPRO_PRISMA_TIMEOUT  $transaction timeout option, in ms (e.g. 5000)
//   REPRO_SLEEP_MS        JS-side sleep inside the tx body, in ms (e.g. 2000)

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const PG_TIMEOUT = requireEnv('REPRO_PG_TIMEOUT', /^\d+(ms|s|min)?$/);
const PRISMA_TIMEOUT_MS = Number(requireEnv('REPRO_PRISMA_TIMEOUT', /^\d+$/));
const SLEEP_MS = Number(requireEnv('REPRO_SLEEP_MS', /^\d+$/));

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

try {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(
        `SET LOCAL idle_in_transaction_session_timeout = '${PG_TIMEOUT}'`,
      );
      await new Promise((resolve) => setTimeout(resolve, SLEEP_MS));
      await tx.$executeRaw`SELECT 1`;
    },
    { timeout: PRISMA_TIMEOUT_MS },
  );
  console.log('TRANSACTION_RESOLVED_WITHOUT_THROW');
} catch (err) {
  console.log('TRANSACTION_THREW:', err?.constructor?.name, '-', err?.message);
}

await prisma.$disconnect();
console.log('SCRIPT_END');

function requireEnv(name, validator) {
  const value = process.env[name];
  if (!value || !validator.test(value)) {
    throw new Error(`Missing or invalid env ${name}=${JSON.stringify(value)}`);
  }
  return value;
}
