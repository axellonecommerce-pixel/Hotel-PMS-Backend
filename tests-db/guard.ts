// Imported first by every database test. Points the code under test at the
// LOCAL test database and refuses anything else, so a test can never touch
// live data. Run the tests with `bun run test:db` (see package.json).
import { existsSync } from "node:fs";
import { localTestDatabaseUrl } from "../scripts/test-db";

if (existsSync(`${process.cwd()}/.env.local`))
  throw new Error("Run the database tests from backend/tests-db (bun run test:db), not from a folder with .env.local: that file holds the live settings.");
process.env.DATABASE_URL = localTestDatabaseUrl();
