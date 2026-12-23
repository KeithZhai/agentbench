import { chromium, type Browser as PWBrowser, type Page as PWPage } from "playwright-core";
import {
  PhaseTimer,
  type BrowserProviderAdapter,
  type ProviderMeta,
} from "@agentbench/core";
import { errorMessage, extractNavBreakdown } from "./pwtypes.js";
import { cdpUrlOf, idOf } from "./sdk-shapes.js";

const ENDPOINT = "https://api.browser.tinyfish.ai";

/**
 * TinyFish Browser (TinyBrowser) adapter.
 *
 * No SDK: the documented REST API is two calls, POST to create a session
 * (returns `session_id` and `cdp_url`) and DELETE /{session_id} to end it.
 * Session create (REST) and CDP attach are measured as separate phases.
 *
 * Sessions default to a residential proxy; it is disabled here
 * (`proxy_config.enabled: false`, documented) so every provider is measured
 * on a direct connection. No start URL is sent, so the session opens on
 * about:blank and the first navigation is timed like everyone else's.
 */
export class TinyFishProvider implements BrowserProviderAdapter {
  readonly name = "tinyfish";
  readonly primitive = "browser" as const;

  availability() {
    const missing = process.env.TINYFISH_API_KEY ? [] : ["TINYFISH_API_KEY"];
    return { available: missing.length === 0, missing };
  }

  meta(): ProviderMeta {
    return {
      sdk: "rest:api.browser.tinyfish.ai",
      sdk_version: "none (REST)",
      plan_tier: process.env.TINYFISH_PLAN_TIER ?? "undisclosed",
    };
  }

  private headers(): Record<string, string> {
    return { "X-API-Key": process.env.TINYFISH_API_KEY as string };
  }

  private async createSession(): Promise<unknown> {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ proxy_config: { enabled: false } }),
      // Docs: session creation can take 10-30 s; allow 60 s.
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`tinyfish: session create returned HTTP ${response.status}`);
    }
    return (await response.json()) as unknown;
  }

  private async releaseSession(sessionId: string): Promise<void> {
    await fetch(`${ENDPOINT}/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      redirect: "error",
      headers: this.headers(),
      signal: AbortSignal.timeout(30_000),
    });
  }

  async runCycle(url: string): ReturnType<BrowserProviderAdapter["runCycle"]> {
    const timer = new PhaseTimer();
    let error: string | undefined;
    let navBreakdown: Record<string, number> | undefined;
    let browser: PWBrowser | null = null;
    let page: PWPage | null = null;
    let sessionId: string | undefined;

    try {
      timer.begin("session_create");
      const session = await this.createSession();
      timer.end("session_create");

      sessionId = idOf(session);
      const connectUrl = cdpUrlOf(session, "tinyfish");

      timer.begin("cdp_connect");
      const pwBrowser = await chromium.connectOverCDP(connectUrl, { timeout: 30_000 });
      const context = pwBrowser.contexts()[0] ?? (await pwBrowser.newContext());
      page = await context.newPage();
      browser = pwBrowser;
      timer.end("cdp_connect");

      timer.begin("first_navigation");
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      timer.end("first_navigation");
    } catch (e) {
      error = errorMessage(e);
    } finally {
      if (page) navBreakdown = await extractNavBreakdown(page);
      if (browser) {
        timer.begin("teardown");
        try {
          await browser.close();
        } catch (e) {
          error ??= errorMessage(e);
        }
        timer.end("teardown");
      }
      // Ends the session even when connect failed, so no slot is left open.
      if (sessionId) {
        try {
          await this.releaseSession(sessionId);
        } catch {
          // session ends server-side on its inactivity timeout anyway
        }
      }
    }

    return {
      phases: timer.snapshot(),
      fusedPhases: [],
      providerMeta: this.meta(),
      ...(navBreakdown !== undefined ? { navBreakdown } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  }

  async dispose(): Promise<void> {}
}
