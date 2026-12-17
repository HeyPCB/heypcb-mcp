/**
 * The server's refresh rotation, as the sign-in tests need it: the rules of
 * `api_rotate_refresh` (the server's migration
 * 20261010180000_api_auth_followups, and the API contract's amendment A9),
 * repeated small. Every refresh token is spent by its first use. One
 * presented again within 120 s of its rotation, while the ONE child that
 * rotation minted is unused, re-rotates once (that child refresh token is
 * revoked). Any other second use — past 120 s, after the child was used, a
 * second re-rotation, a revoked token — ends the whole sign-in as
 * `refresh_reuse`. A revoke ends it as `client`.
 *
 * Faults are queued, one per token request, to lose or slow an answer AFTER
 * the server rotated, or to answer without rotating.
 */
import type http from "node:http";

export const GRACE_MS = 120_000;

export type RotationFault =
  /** Answer this, and rotate nothing (refused before rotating, or a host that never reached the server). */
  | { kind: "status"; status: number; body?: Record<string, unknown> }
  /** Rotate, then close the connection without answering. */
  | { kind: "drop" }
  /** Rotate, then answer this status instead of the tokens (a gateway that lost the answer). */
  | { kind: "rotateThen"; status: number }
  /** Rotate, then answer after `ms`. */
  | { kind: "slow"; ms: number }
  /** Rotate, then answer once `until` settles (the test decides when). */
  | { kind: "hold"; until: Promise<void> };

type Tok = { consumedAt: number | null; revokedAt: number | null; parent: string | null };

export type Outcome = "rotated" | "regrace" | "reused" | "unknown" | "ended" | "refused";

export class RotationModel {
  readonly tokens = new Map<string, Tok>();
  /** Each refresh token presented, in order, and what came of it. */
  readonly log: Array<{ token: string; outcome: Outcome }> = [];
  readonly faults: RotationFault[] = [];
  /** How the sign-in ended, or null while it lives. */
  ended: null | "refresh_reuse" | "client" = null;
  /** Called once a request has rotated, before its answer goes (or is lost). */
  onRotated: (() => void) | null = null;
  private n = 0;

  constructor(
    readonly first: string,
    readonly now: () => number = Date.now
  ) {
    this.tokens.set(first, { consumedAt: null, revokedAt: null, parent: null });
  }

  /** How many times `token` was presented. */
  presented(token: string): number {
    return this.log.filter((l) => l.token === token).length;
  }

  /** The refresh token that would rotate now (the session's unspent, unrevoked one). */
  get live(): string | null {
    if (this.ended) return null;
    for (const [hash, t] of this.tokens) if (t.consumedAt === null && t.revokedAt === null) return hash;
    return null;
  }

  rotate(rt: string): { status: number; body: Record<string, unknown> } {
    const invalid = { status: 400, body: { error: "invalid_grant", error_description: "This refresh token was already used, so the sign-in has been ended for safety. Sign in again." } };
    const tok = this.tokens.get(rt);
    if (!tok) {
      this.log.push({ token: rt, outcome: "unknown" });
      return invalid;
    }
    if (this.ended) {
      this.log.push({ token: rt, outcome: "ended" });
      return invalid;
    }
    const now = this.now();
    let outcome: Outcome = "rotated";
    if (tok.consumedAt !== null || tok.revokedAt !== null) {
      const kids = [...this.tokens.values()].filter((t) => t.parent === rt);
      if (tok.revokedAt === null && now - tok.consumedAt! <= GRACE_MS && kids.length === 1 && kids[0].consumedAt === null && kids[0].revokedAt === null) {
        outcome = "regrace";
        kids[0].revokedAt = now;
      } else {
        this.ended = "refresh_reuse";
        this.log.push({ token: rt, outcome: "reused" });
        return invalid;
      }
    } else {
      tok.consumedAt = now;
    }
    const k = ++this.n;
    const refresh = `hpcb_rt_GEN${k}abcdefghijk`;
    this.tokens.set(refresh, { consumedAt: null, revokedAt: null, parent: rt });
    this.log.push({ token: rt, outcome });
    return { status: 200, body: { access_token: `hpcb_at_GEN${k}abcdefghijk`, refresh_token: refresh, token_type: "Bearer", expires_in: 3600, scope: "account:read" } };
  }

  revoke(token: string): void {
    if (this.tokens.has(token) && !this.ended) this.ended = "client";
  }

  /** Answer one POST /oauth/token refresh request, faults applied. */
  async answer(rt: string, res: http.ServerResponse, json: (res: http.ServerResponse, status: number, body: unknown) => void): Promise<void> {
    const fault = this.faults.shift();
    if (fault?.kind === "status") {
      this.log.push({ token: rt, outcome: "refused" });
      return json(res, fault.status, fault.body ?? {});
    }
    const a = this.rotate(rt);
    if (a.status === 200) this.onRotated?.();
    if (fault?.kind === "drop") {
      res.destroy();
      return;
    }
    if (fault?.kind === "rotateThen") {
      res.writeHead(fault.status, { "content-type": "text/html" });
      res.end("<html>Bad gateway</html>");
      return;
    }
    if (fault?.kind === "slow") await new Promise((r) => setTimeout(r, fault.ms));
    if (fault?.kind === "hold") await fault.until;
    if (res.destroyed || res.writableEnded) return;
    json(res, a.status, a.body);
  }
}
