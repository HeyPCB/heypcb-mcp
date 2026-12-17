/**
 * Another process for the sign-in tests, as a second agent's `@heypcb/mcp`
 * on the same computer would be: one `Auth.renew` over the stored sign-in,
 * printing what came back as one JSON line.
 *
 *   node renew-child.js <mcpUrl> <credentials.json> <rejected access token> <lock times as JSON>
 */
import { Auth } from "../src/auth.ts";
import { CredentialStore } from "../src/credentials.ts";
import { RefusalError } from "../src/refusal.ts";
import { configFor } from "./helpers.ts";

const [mcpUrl, file, rejected, lockTimes] = process.argv.slice(2);
const auth = new Auth(configFor(mcpUrl), new CredentialStore(file, { lockTimes: JSON.parse(lockTimes) }), { sleep: async () => {} });
process.stdout.write(JSON.stringify({ started: true }) + "\n");
try {
  const token = await auth.renew(rejected);
  process.stdout.write(JSON.stringify({ ok: true, token }) + "\n");
} catch (err) {
  process.stdout.write(JSON.stringify({ ok: false, code: err instanceof RefusalError ? err.refusal.code : String(err) }) + "\n");
}
