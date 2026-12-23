import { TinyFish } from "@tiny-fish/sdk";
import { chromium, type Browser as PWBrowser, type Page as PWPage } from "playwright-core";
import {
  PhaseTimer,
  type BrowserProviderAdapter,
  type ProviderMeta,
} from "@agentbench/core";
import { errorMessage, extractNavBreakdown } from "./pwtypes.js";
import { runStealthWithSteps, type StealthCycleResult } from "./stealth-helpers.js";
import { sdkVersion } from "./solari.js";
import { cdpUrlOf, idOf } from "./sdk-shapes.js";

const RELEASE_ENDPOINT = "https://api.browser.tinyfish.ai";

/**
 * TinyFish Browser adapter.
 *
 * `browser.sessions.create()` returns `session_id` and `cdp_url`; create and
 * CDP attach are measured separately. Sessions default to a residential
 * proxy, disabled here so every provider runs on a direct connection
 * (disclosed in meta). The SDK has no terminate call, so release uses the
 * documented DELETE endpoint.
 */
export class TinyFishProvider implements BrowserProviderAdapter {
  readonly name = "tinyfish";
  readonly primitive = "browser" as const;
  private client: TinyFish | null = null;

  availability() {
    const missing = process.env.TINYFISH_API_KEY ? [] : ["TINYFISH_API_KEY"];
    return { available: missing.length === 0, missing };
  }

  meta(): ProviderMeta {
    return {
      sdk: "@tiny-fish/sdk",
      sdk_version: sdkVersion("@tiny-fish/sdk"),
      plan_tier: process.env.TINYFISH_PLAN_TIER ?? "undisclosed",
      config: { proxy: "disabled" },
    };
  }

  private getClient(): TinyFish {
    // One attempt per cycle: a failed create is a data row, not a retry.
    this.client ??= new TinyFish({
      apiKey: process.env.TINYFISH_API_KEY as string,
      maxRetries: 0,
      timeout: 60_000,
    });
    return this.client;
  }

  private async createSession(): Promise<unknown> {
    // timeout_seconds bounds any session whose release fails.
    return (await this.getClient().browser.sessions.create({
      timeout_seconds: 60,
      proxy_config: { enabled: false },
    })) as unknown;
  }

  private async release(sessionId: string): Promise<void> {
    // 204 ends it, 404 means already gone; 409/429/5xx are "not confirmed, retry".
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(`${RELEASE_ENDPOINT}/${encodeURIComponent(sessionId)}`, {
          method: "DELETE",
          redirect: "error",
          headers: { "X-API-Key": process.env.TINYFISH_API_KEY as string },
          signal: AbortSignal.timeout(30_000),
        });
        if (response.status === 204 || response.status === 404) return;
        const wait = Number(response.headers.get("retry-after"));
        await new Promise((r) => setTimeout(r, Number.isFinite(wait) && wait > 0 ? Math.min(wait, 10) * 1000 : 1000));
      } catch {
        // network error: retry
      }
    }
    console.warn(`tinyfish: release of ${sessionId} not confirmed; it ends on its 60 s inactivity timeout`);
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
      if (sessionId) await this.release(sessionId);
    }

    return {
      phases: timer.snapshot(),
      fusedPhases: [],
      providerMeta: this.meta(),
      ...(navBreakdown !== undefined ? { navBreakdown } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  }

  async runStealthCycle(): Promise<StealthCycleResult> {
    return runStealthWithSteps({
      create: async () => {
        const session = await this.createSession();
        const sessionId = idOf(session);
        const pwBrowser = await chromium.connectOverCDP(cdpUrlOf(session, "tinyfish"), { timeout: 30_000 });
        const context = pwBrowser.contexts()[0] ?? (await pwBrowser.newContext());
        const page = await context.newPage();
        return {
          page,
          cleanup: async () => {
            await pwBrowser.close();
            if (sessionId) await this.release(sessionId);
          },
        };
      },
    });
  }

  async dispose(): Promise<void> {
    this.client = null;
  }
}
