import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { getActiveAccountPaths, writeFileAtomic } from "./account-paths.js";
import { getDefaultChromeManager, inEnglish, isSignInUrl } from "./chrome.js";
import { getConfig } from "./config.js";
import { AppError, ERROR_CODES } from "./errors.js";
import {
  classifyTileFailure,
  CreditExhaustedError,
  evaluatePreSubmitCredits,
  isCreditExhaustedText,
  parseBalanceCredits,
  parseQuotedCredits,
} from "./flow-credits.js";
import { t } from "./i18n.js";
import type { Job } from "./queue.js";
import { extractZip } from "./platform.js";
import { stageCopy } from "./stage-files.js";

export { matchScenes } from "./flow-agent-plan.js";

export interface FlowState {
  url: string;
  connected?: boolean;
  signedIn: boolean;
  inProject: boolean;
  authInProgress?: boolean;
  plan?: string;
  credits_remaining?: number;
  balanceUpdatedAt?: string;
  composer?: string;
  hint?: string;
}

const getFlowPage = async () => {
  const { profileDir, lastProjectUrl } = getActiveAccountPaths();
  return (await getDefaultChromeManager().getFlowPage(profileDir, lastProjectUrl)).page;
};

const IMAGE_TIMEOUT_MS = 3 * 60_000;
const VIDEO_TIMEOUT_MS = 12 * 60_000;
const FAILURE_TEXT = /failed|couldn.t|unable/i;

export const pause = (page: Page, ms: number) => page.waitForTimeout(ms);

// `detailed` opens the account panel to read the balance, so it must not run while a generation is driving the page.
export async function getFlowState(detailed = false): Promise<FlowState> {
  const cfg = getConfig();
  const { profileDir, lastProjectUrl } = getActiveAccountPaths();
  const { page, authInProgress } = await getDefaultChromeManager().getFlowPage(profileDir, lastProjectUrl);
  const url = page.url();
  const signedIn = !authInProgress && !isSignInUrl(url, cfg);
  const inProject = signedIn && /\/project\//.test(url);
  const state: FlowState = { url, connected: true, signedIn, inProject, authInProgress };
  if (!signedIn) state.hint = authInProgress ? t("hint.authInProgress") : t("hint.signIn");
  else if (!inProject) state.hint = t("hint.noProject");
  else if (detailed) {
    state.plan = await page.getByRole("button", { name: "Account details" }).innerText().then((x) => x.trim().split("\n")[0], () => undefined);
    state.credits_remaining = await readCredits(page).catch(() => undefined);
    // The trigger is `hidden` while Flow Agent is on or docked in its side panel; say so instead of waiting 30 s.
    state.composer =
      (await settingsTrigger(page).innerText({ timeout: 2000 }).then((x) => x.replace(/\s+/g, " ").trim(), () => undefined)) ??
      ((await page.locator("flow-agent-panel").isVisible().catch(() => false))
        ? "Flow Agent side panel open (closed automatically before a job)"
        : (await agentPressed(page))
          ? "Flow Agent on (switched off automatically before a job)"
          : undefined);
  }
  return state;
}

export async function requireFlowProject(): Promise<Page> {
  const state = await getFlowState();
  if (!state.signedIn) throw new AppError(503, ERROR_CODES.AUTH_REQUIRED, state.hint ?? t("error.AUTH_REQUIRED"));
  if (!state.inProject) throw new AppError(409, ERROR_CODES.NOT_IN_PROJECT, state.hint ?? t("error.NOT_IN_PROJECT"));
  return getFlowPage();
}

// Menus close on Escape; the account panel does not and needs its own close button.
async function dismissOverlays(page: Page): Promise<void> {
  await leaveSideMenu(page);
  await closeWhatsNew(page);
  await page.keyboard.press("Escape");
  const closePanel = page.getByRole("button", { name: "Close account panel" });
  if (await closePanel.isVisible().catch(() => false)) await closePanel.click({ timeout: 5000 }).catch(() => {});
  await clearBackdrops(page);
  await declineCookieBar(page);
}

// Google's cookie bar (`.glue-cookie-notification-bar`, "Agree" / "No thanks", seen 2026-12-05) sits across the bottom
// of the page over the composer and swallowed every click on the Settings trigger. The user's standing call: always
// press "No thanks", never "Agree". Google remembers the answer per profile.
async function declineCookieBar(page: Page): Promise<void> {
  const no = page.locator(".glue-cookie-notification-bar").getByRole("button", { name: "No thanks", exact: true });
  if (!(await no.isVisible().catch(() => false))) return;
  await no.click({ timeout: 4000 }).catch(() => {});
  await pause(page, 600);
}

// Flow's "What's new" popup (mapped 2026-12-06 after every image job of another app failed on 'Settings trigger').
// After an update Flow opens dialog "What's new" (`flow-change-log-modal`) over the project once: an iframe of slides
// whose `Next` controls are labels with role=button, and below it `View all changelogs` (closes it and leaves the
// project for /changelogs) and `Get started`. Escape and the blurred backdrop do nothing and `Get started` stays
// disabled until the last slide has been shown, so the page behind it cannot be used and every step waits out its
// timeout. This pages through the slides and presses Get started; if that never enables, View all changelogs closes
// it and the project is loaded again.
export async function closeWhatsNew(page: Page): Promise<boolean> {
  const modal = page.locator("flow-change-log-modal");
  if (!(await modal.count().catch(() => 0))) return false;
  if (process.env.FLOW_MCP_DEBUG) console.error("[flow-mcp] closing Flow's What's new popup");
  const start = modal.getByRole("button", { name: "Get started" });
  const slides = modal.frameLocator("iframe");
  for (let i = 0; i < 15 && !(await start.isEnabled().catch(() => false)); i++) {
    const next = slides.getByRole("button", { name: "Next" }).locator("visible=true").first();
    if (!(await next.count().catch(() => 0))) {
      await pause(page, 700);
      continue;
    }
    await next.click({ timeout: 3000 }).catch(() => {});
    await pause(page, 600);
  }
  if (await start.isEnabled().catch(() => false)) {
    await start.click({ timeout: 5000 }).catch(() => {});
  } else {
    const back = page.url();
    const all = modal.getByRole("button", { name: "View all changelogs" });
    if (await all.count()) {
      await all.click({ timeout: 5000 }).catch(() => {});
      await page.waitForURL(/\/changelogs/, { timeout: 10_000 }).catch(() => {});
      await page.goto(inEnglish(back), { waitUntil: "domcontentloaded" });
      await pause(page, 2500);
    }
  }
  await modal.waitFor({ state: "detached", timeout: 8000 }).catch(() => {});
  if (await modal.count().catch(() => 0)) {
    throw new Error("Flow is showing its \"What's new\" popup and it would not close. Close it in the Flow window (page through it and press Get started), then try again.");
  }
  return true;
}

// Some of Flow's menus ignore Escape (the agent's model menu did, 2026-10-13), and the invisible backdrop behind an
// open menu ("cdk-overlay-backdrop settings-menu-backdrop") then swallows every click on the page: that is how an agent
// batch failed with "Could not switch Agent mode on". Clicking the backdrop is how such a menu closes, picking nothing.
async function clearBackdrops(page: Page): Promise<void> {
  const showing = page.locator(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
  for (let i = 0; i < 4 && (await showing.count().catch(() => 0)); i++) {
    await showing.last().click({ force: true, timeout: 4000 }).catch(() => {});
    await pause(page, 500);
  }
}

// The agent's switch was renamed "Agent" -> "Flow Agent" (seen 2026-11-21); either name, and nothing else, is it.
const agentToggle = (page: Page) => page.getByRole("button", { name: /^(Flow )?Agent$/ });

// undefined = Flow shows no switch at all (some accounts get a composer without one).
async function agentPressed(page: Page): Promise<boolean | undefined> {
  const agent = agentToggle(page);
  if (!(await agent.isVisible().catch(() => false))) return undefined;
  return (await agent.getAttribute("aria-pressed", { timeout: 3000 }).catch(() => null)) === "true";
}

// AGENT-FIRST LAYOUT (Settings > General > "Use the new Flow Agent", early access for Ultra from 2026-12-15, mapped
// 2026-12-16). There is no Flow Agent switch: the prompt box ("Describe your goal, @ to add media, / for direct
// prompting") talks to the agent unless a direct command is picked by typing "/" (listbox "Commands": /image, /video,
// /animate = start and end frames). A picked command shows as a chip outside the editor (div.direct-command-chip, text
// "Image" + button "Remove command") and brings back the "Settings trigger" with the old popover, minus the
// Image|Video and Frames|Ingredients radios (the command chooses those).
async function isAgentFirst(page: Page): Promise<boolean> {
  if (await agentToggle(page).isVisible().catch(() => false)) return false;
  if (await page.getByRole("button", { name: "Remove command" }).isVisible().catch(() => false)) return true;
  return page.getByRole("textbox", { name: /for direct prompting/ }).isVisible().catch(() => false);
}

type DirectCommand = "image" | "video" | "animate";

// null = no command: the prompt goes to the agent.
async function useCommand(page: Page, command: DirectCommand | null): Promise<void> {
  const remove = page.getByRole("button", { name: "Remove command" });
  if (await remove.isVisible().catch(() => false)) {
    await remove.click({ timeout: 5000 });
    await pause(page, 500);
  }
  if (!command) return;
  await clearPrompt(page);
  await page.keyboard.type("/");
  const option = page.getByRole("listbox", { name: "Commands" }).getByRole("option", { name: new RegExp(`^/${command}\\b`) });
  await option.waitFor({ state: "visible", timeout: 5000 });
  await option.click();
  if (!(await remove.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false)))
    throw new Error(`Flow's /${command} command did not take: the prompt box is still talking to the agent.`);
  await pause(page, 600);
}

// The agent's own image model, set to the newest Nano Banana like single images. Best effort: a batch never fails over it.
// Since 2026-11-21 it is a radio group "Model" inside the "Image defaults" sub-panel (radios "🍌 Nano Banana 2.1" ...).
async function pickAgentImageModel(page: Page, scope: Locator = page.locator("flow-agent-panel")): Promise<void> {
  const group = scope.getByRole("radiogroup", { name: "Model" });
  const radios = group.getByRole("radio");
  if (!(await radios.first().isVisible().catch(() => false))) return;
  // The radios are bare <input>s named by their <label>: no aria-label, no text of their own, so reading attributes gave
  // empty names and the agent silently stayed on its old model (found 2026-12-08 when Nano Banana 3 arrived). The
  // accessibility snapshot carries the computed names, in the same order as the radios.
  const names = [...(await group.ariaSnapshot()).matchAll(/- radio "((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\s+/g, " ").trim());
  const index = names.length === (await radios.count()) ? newestNanoBanana(names) : -1;
  if (index < 0 || (await radios.nth(index).isChecked().catch(() => true))) return;
  // A click on the <input> itself times out (its label takes the pointer); the label's own text is what a person clicks.
  await group.getByText(names[index], { exact: true }).first().click({ timeout: 4000 }).catch(() => radios.nth(index).click({ timeout: 2000, force: true }).catch(() => {}));
  await pause(page, 400);
}

// The agent settings panel replaces the composer, hiding the Agent button. Back leaves it; since 2026-11-21 the defaults
// sit one level deeper ("Image defaults"), so it can take two Backs. Changes there save as they are made.
// Since 2026-11-24 an agent conversation stays open as a panel docked on the right (`flow-agent-panel`, header with
// "Open session history", "Agent settings", "Close"). While it shows, the page's own prompt box, Settings trigger and
// Flow Agent switch are gone, so every job that needs the plain composer closes it first. Closing it ends nothing.
// "Use side panel" (seen 2026-12-04 on a second account, sticky per account) docks it the same way: no Flow Agent switch,
// and the Settings trigger is `hidden`, so every lookup waited 30 s. Close brings the bottom bar back; the agent stays on.
async function closeAgentPanel(page: Page): Promise<void> {
  const header = page.locator("flow-agent-panel .agent-panel-header").getByRole("button", { name: "Close", exact: true });
  const close = (await header.isVisible().catch(() => false)) ? header : page.locator("flow-agent-panel").getByRole("button", { name: "Close", exact: true }).first();
  if (!(await close.isVisible().catch(() => false))) return;
  await close.click({ timeout: 5000 }).catch(() => {});
  await pause(page, 1200);
}

async function closeAgentSettings(page: Page): Promise<void> {
  // Agent-first layout: the defaults open in Flow's own Settings dialog (Close), the confirm and mode choices in a
  // popover, dialog "Agent settings" (Escape or a click on its backdrop).
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  if (await settings.isVisible().catch(() => false)) {
    await settings.getByRole("button", { name: "Close", exact: true }).click({ timeout: 5000 }).catch(() => {});
    await pause(page, 600);
  }
  if (await page.getByRole("dialog", { name: "Agent settings", exact: true }).isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    await pause(page, 400);
    await clearBackdrops(page);
  }
  const back = page.locator("flow-agent-panel").getByRole("button", { name: "Back", exact: true });
  for (let i = 0; i < 3 && (await back.isVisible().catch(() => false)); i++) {
    await clearBackdrops(page);
    await back.click({ timeout: 5000 }).catch(() => {});
    await pause(page, 800);
  }
}

// The balance only shows inside the account panel. That panel also holds "Sign out": never touch anything else in it.
export async function readCredits(page: Page): Promise<number | undefined> {
  await dismissOverlays(page);
  await scrollToTop(page);
  await page.getByRole("button", { name: "Account details" }).click({ timeout: 5000 });
  const link = page.getByRole("link", { name: /Google Flow credits/ });
  try {
    await link.waitFor({ state: "visible", timeout: 5000 });
    return parseBalanceCredits(await link.innerText());
  } finally {
    await dismissOverlays(page);
    await pause(page, 300);
  }
}

export async function hasInsufficientCreditsUi(page: Page): Promise<boolean> {
  const addLink = page.getByRole("link", { name: /add ai credits/i }).first();
  if (await addLink.isVisible().catch(() => false)) return true;
  const addBtn = page.getByRole("button", { name: /add ai credits/i }).first();
  if (await addBtn.isVisible().catch(() => false)) return true;
  const alertText = await page
    .locator('.cdk-overlay-container, flow-base-prompt-box, [role="alert"], [role="status"]')
    .allInnerTexts()
    .then((xs) => xs.join("\n"), () => "");
  return isCreditExhaustedText(alertText);
}

const settingsTrigger = (page: Page) => page.getByRole("button", { name: "Settings trigger" });

// Every finished tile carries its media id in data-media-id; some thumbnails also have it in the URL, but Flow
// serves signed /asb/ links with no uuid, so the attribute comes first and the URL is only a fallback.
// Video tiles at rest expose neither, and their signed thumbnail URL is re-signed over time - using it as a handle
// made old tiles look new. Titles are stable, so an id-less tile is identified by its title instead.
const TILE_ID_JS = `(tile) => {
  if (tile.querySelector("flow-collection-tile")) return undefined;
  const media = tile.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
  const id = media && (media.getAttribute("data-media-id") || media.getAttribute("src")?.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0]);
  if (id) return id;
  const title = tile.getAttribute("aria-label");
  return title ? "title:" + title : undefined;
}`;

export async function mediaIds(page: Page): Promise<string[]> {
  return page.evaluate(
    (js) => [...document.querySelectorAll("flow-grid-tile-container")].map(eval(js)).filter(Boolean) as string[],
    TILE_ID_JS,
  );
}

// The grid is virtualised and the top bar hides once it is scrolled, so every step starts from the top,
// where new tiles appear.
export async function scrollToTop(page: Page): Promise<void> {
  await page.evaluate(() => document.querySelectorAll(".page-container").forEach((e) => (e.scrollTop = 0)));
  await pause(page, 400);
}

// Titles survive re-scans; the signed thumbnail URL used as a fallback handle does not (Flow re-signs it), so
// anything that has to find the same tile again should go through here.
const tileOf = (page: Page, asset: FlowAsset) =>
  asset.name
    ? page.locator(`flow-grid-tile-container[aria-label="${asset.name.replace(/"/g, '\\"')}"]`).first()
    : mediaTile(page, asset.id!);

export const mediaTile = (page: Page, id: string) =>
  page
    .locator(
      id.startsWith("title:")
        ? `flow-grid-tile-container[aria-label="${id.slice(6).replace(/"/g, '\\"')}"]`
        : `flow-grid-tile-container:has([data-media-id="${id}"]), flow-grid-tile-container:has([src*="${id}"])`,
    )
    .first();

// A failed generation becomes a <flow-error-tile> ("Failed ... You have not been charged") with Flow's own Retry
// button. Old failures can sit anywhere in the grid, so only error tiles above the first already-known tile count.
export async function newErrorTiles(page: Page, known: Iterable<string>): Promise<number> {
  return page.evaluate(([ids, js]: [string[], string]) => {
    const seen = new Set(ids);
    let errors = 0;
    for (const tile of document.querySelectorAll("flow-grid-tile-container")) {
      const id = (eval(js) as (t: Element) => string | undefined)(tile);
      if (id && seen.has(id)) break;
      if (tile.querySelector("flow-error-tile")) errors++;
    }
    return errors;
  }, [[...known], TILE_ID_JS] as [string[], string]);
}

// Flow says WHY on the tile (".error-message-text"): a busy server, or a policy refusal such as "This prompt might
// violate our policies about generating prominent people". The second never succeeds on retry, so it must not be
// retried and the user must see Flow's own words, not a generic "failed".
export async function errorReason(page: Page): Promise<string> {
  return page
    .locator("flow-grid-tile-container flow-error-tile")
    .first()
    .evaluate((el) => ((el.querySelector(".error-message-text") as HTMLElement | null)?.innerText || (el as HTMLElement).innerText).replace(/\s+/g, " ").trim())
    .catch(() => "");
}

// Flow's Retry replaces the failed tile with a fresh render of the same prompt and settings, free of charge.
// Tiles produced by Agent mode only offer Delete, so the button may not be there at all.
async function retryErrorTile(page: Page, tile: Locator): Promise<boolean> {
  await hoverTile(page, tile);
  const retry = tile.getByRole("button", { name: "Retry" });
  if (!(await retry.isVisible({ timeout: 2000 }).catch(() => false))) return false;
  await retry.click({ timeout: 10_000 });
  await pause(page, 1500);
  await scrollToTop(page);
  return true;
}

// Big batches put more new tiles in the grid than Flow renders at once, so this walks down from the top, pressing
// Retry on every failed tile it meets, until it reaches a tile that existed before the job (or the end of the grid).
// Agent-mode failures offer no Retry button; the walk then stops and reports what it counted.
export async function retryNewErrorTiles(
  page: Page,
  known: Iterable<string>,
  dryRun = false,
): Promise<{ errors: number; reachedKnown: boolean; retried: number }> {
  const ids = [...known];
  let errors = 0;
  let retried = 0;
  let reachedKnown = false;
  let retryable = true;
  for (let pass = 0; pass < 80; pass++) {
    await scrollToTop(page);
    let found = false;
    for (let step = 0; step < 60 && !found && !reachedKnown; step++) {
      const state = await page.evaluate(([known, js]: [string[], string]) => {
        const seen = new Set(known);
        for (const tile of document.querySelectorAll("flow-grid-tile-container")) {
          const id = (eval(js) as (t: Element) => string | undefined)(tile);
          const name = tile.getAttribute("aria-label");
          if ((id && seen.has(id)) || (name && seen.has(name))) return "known";
          if (tile.querySelector("flow-error-tile")) return "error";
        }
        return "none";
      }, [ids, TILE_ID_JS] as [string[], string]);
      if (state === "known") reachedKnown = true;
      else if (state === "error") {
        found = true;
        errors++;
        if (dryRun) break;
        retryable = await retryErrorTile(page, page.locator("flow-grid-tile-container:has(flow-error-tile)").first());
        if (!retryable) break;
        retried++;
      } else {
        const moved = await page.evaluate(() => {
          const el = document.querySelector(".page-container");
          if (!el) return false;
          const top = el.scrollTop;
          el.scrollTop = top + el.clientHeight * 0.8;
          return el.scrollTop > top;
        });
        if (!moved) reachedKnown = true;
        await pause(page, 400);
      }
    }
    // A successful Retry reshuffles the grid (the new render jumps to the top), so the walk starts again.
    if (!found || dryRun || !retryable) break;
  }
  await scrollToTop(page);
  return { errors, reachedKnown, retried };
}

type MediaKind = "image" | "video";

// New tiles that can be the result we are waiting for. Three things looked "new" here without being it (2026-10-09:
// 31 finished clips reported failed with "tile menu has no Download item. It offered: Delete"):
// - our OWN uploads (first/last frames, references - always named fm-<job>-...): an upload's tile shows up while it is
//   still processing and only gets its final id a moment later, after the "before" snapshot, so it read as new;
// - a tile of the wrong kind, such as the still that "Save frame" makes on the way to a continuation clip;
// - a tile still rendering ("NN%").
export async function freshMedia(page: Page, before: string[], kind?: MediaKind): Promise<string[]> {
  const tiles = await page.evaluate(
    (js) => {
      const idOf = eval(js) as (t: Element) => string | undefined;
      return [...document.querySelectorAll("flow-grid-tile-container")].map((t) => ({
        id: idOf(t),
        kind: t.querySelector("flow-video-tile") ? "video" : t.querySelector("flow-image-tile") ? "image" : "other",
        label: t.getAttribute("aria-label") ?? "",
        // For the first seconds after Start generation, before any "NN%" shows, a new video tile is titled with the
        // prompt itself and has no thumbnail; then it takes a short title of Flow's own and counts up; finished, it
        // has its thumbnail (watched live 2026-10-16, a 4 s clip: prompt title at 9 s, "0%" at 12 s, 100% at 34 s,
        // thumbnail at 35 s). The old test - no "NN%" means done - took the tile in those first seconds and lost a
        // user's clip. A video without its thumbnail counts as busy.
        busy:
          /\d+%/.test((t as HTMLElement).innerText) ||
          (!!t.querySelector("flow-video-tile") && !t.querySelector('img[alt="Generated video thumbnail"], video')),
      }));
    },
    TILE_ID_JS,
  );
  const ours = tiles.filter((t) => t.id && !before.includes(t.id) && !t.label.startsWith("fm-") && !t.busy && (!kind || t.kind === kind));
  return [...new Set(ours.map((t) => t.id!))];
}

async function waitForNewMedia(page: Page, before: string[], count: number, timeoutMs: number, job?: Job, kind?: MediaKind): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let retriesLeft = job?.params.retries ?? 1;
  let failures = 0;
  let seen = "";
  while (Date.now() < deadline) {
    await pause(page, 2000);
    const fresh = await freshMedia(page, before, kind);
    // New tiles are listed first, so anything beyond the requested count is not ours.
    if (fresh.length >= count) {
      const picked = fresh.slice(0, count);
      // A video has no media id and is tracked by its title, which Flow may still change right after finishing: take
      // it only once the same titles show twice running, or the download looks for a name that no longer exists.
      const settled = !picked.some((id) => id.startsWith("title:")) || picked.join("|") === seen;
      if (settled) return picked;
      seen = picked.join("|");
      if (job) job.progress = "Flow is finishing the video";
      continue;
    }
    const progress = await page.evaluate(() =>
      [...document.querySelectorAll("flow-grid-tile-container")].slice(0, 8).map((t) => (t as HTMLElement).innerText.match(/\d+%/)?.[0]).filter(Boolean),
    );
    if (job) job.progress = progress.join(", ") || undefined;
    const errors = progress.length ? 0 : await newErrorTiles(page, before);
    if (!errors) continue;
    failures += errors;
    const reason = await errorReason(page);
    const failureKind = classifyTileFailure(reason);
    if (failureKind === "policy") {
      const hint = /prominent|public figure|celebrit/i.test(reason)
        ? " Flow thinks a face in this scene looks like a real, well-known person, usually one from an uploaded photo or a character made from one. Retrying will not change that: use a character drawn from a description (flow_character with `describe`) instead."
        : " Retrying the same prompt will not change that.";
      throw new Error(`Flow refused this generation on policy grounds: "${reason}" Nothing was charged.${hint}`);
    }
    if (failureKind === "credit_exhausted") {
      const creditsRemaining = await readCredits(page).catch(() => undefined);
      throw new CreditExhaustedError({ requiredCost: job?.credits, creditsRemaining, reason });
    }
    if (retriesLeft > 0) {
      retriesLeft--;
      if (job) job.progress = "Flow failed, retrying";
      const retried = await retryErrorTile(page, page.locator("flow-grid-tile-container:has(flow-error-tile)").first());
      if (retried) continue;
    }
    if (fresh.length) return fresh;
    throw new Error(`Flow failed this generation ${failures} time(s) ("${reason || "Sorry, this image/video failed to generate"}"). Nothing was charged. Try again later or reword the prompt.`);
  }
  throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Flow to finish.`);
}

async function openSettings(page: Page): Promise<void> {
  // Classic layout: the popover's "Image" radio (proven since 2026-09). Agent-first layout: no Image radio, so the
  // x1-x4 radios inside the popover itself (scoped, so a hidden x1 elsewhere can never make an open popover look shut).
  const classic = page.getByRole("radio", { name: "Image", exact: true });
  const direct = page.locator(".cdk-overlay-pane").getByRole("radio", { name: /^x[1-4]$/ }).first();
  const open = async () => (await classic.isVisible().catch(() => false)) || (await direct.isVisible().catch(() => false));
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await open()) return;
    await declineCookieBar(page);
    await clearBackdrops(page);
    let why = "";
    await settingsTrigger(page)
      .click({ timeout: 5000 })
      .catch((err: Error) => {
        const lines = err.message.split("\n").map((l) => l.trim());
        why = (lines.find((l) => /intercepts pointer events|not visible|not enabled|detached|not stable|resolved to 0/.test(l)) ?? lines[0]).slice(0, 240);
      });
    if (why && attempt === 2) throw new Error(`Could not click Flow's Settings trigger, so model, length and aspect cannot be set (${why}).`);
    for (let t = 0; t < 10 && !(await open()); t++) await pause(page, 300);
  }
  if (!(await open())) throw new Error("Could not open Flow's generation settings popover.");
}

async function pickRadio(page: Page, name: string | RegExp): Promise<void> {
  const radio = page.getByRole("radio", { name, exact: typeof name === "string" }).first();
  // The Escape that closes the model menu when no model change is needed can close the whole settings popover with
  // it (a brand-new project already on the newest Nano Banana: "Flow has no "x2" option"), so reopen it and look again.
  if (!(await radio.isVisible().catch(() => false))) await openSettings(page).catch(() => undefined);
  if (!(await radio.isVisible().catch(() => false))) {
    throw new Error(`Flow has no "${name}" option for the current mode/model.`);
  }
  if (!(await radio.isChecked())) {
    await radio.click();
    await pause(page, 500);
  }
}

// Image aspect ratios moved into a menu (mapped 2026-12-04/06): the composer's image settings and the agent's "Image
// defaults" both show a button "Aspect ratio: 16:9" that opens a menu of menuitemradio items named "<ratio> <name>"
// ("16:9 Widescreen", "1:8 Skyscraper"); picking one closes only the menu. Video mode still has radios "16:9" / "9:16".
// The shape lists live in schemas.ts (zod only) and are re-exported here.
export { CLASSIC_ASPECTS, IMAGE_ASPECTS } from "./schemas.js";

async function pickAspect(page: Page, ratio: string, scope?: Locator): Promise<void> {
  const where = scope ?? page;
  const button = where.getByRole("button", { name: /^Aspect ratio:/ }).first();
  // The model menu's Escape can close the whole settings popover; open it again before deciding there is no menu.
  if (!scope && !(await button.isVisible().catch(() => false))) await openSettings(page).catch(() => undefined);
  if (!(await button.isVisible().catch(() => false))) {
    if (scope) throw new Error(`Flow's agent settings show no aspect ratio control (wanted ${ratio}).`);
    return pickRadio(page, ratio);
  }
  const current = () => button.getAttribute("aria-label").then((l) => (l ?? "").replace(/^Aspect ratio:\s*/, "").trim());
  if ((await current()) === ratio) return;
  await button.click({ timeout: 5000 });
  const item = page.getByRole("menuitemradio", { name: new RegExp(`^${ratio.replace(":", "\\:")}(\\s|$)`) }).first();
  if (!(await item.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false))) {
    const offered = await page.getByRole("menuitemradio").allInnerTexts().catch(() => []);
    await page.keyboard.press("Escape");
    throw new Error(`Flow has no ${ratio} aspect ratio here. It offered: ${offered.map((t) => t.replace(/\s+/g, " ").trim()).join(", ")}`);
  }
  await item.click();
  await pause(page, 500);
  // One Escape closes only this menu, never the popover (2026-12-04), so a menu left open is shut that way.
  if (await item.isVisible().catch(() => false)) await page.keyboard.press("Escape");
  if ((await current()) !== ratio) throw new Error(`Flow did not switch the aspect ratio to ${ratio} (it shows ${await current()}).`);
}

// Image jobs use the newest Nano Banana unless another model is named (the user's call, 2026-10-13: "should always
// default to latest"). The menu then held Nano Banana Pro, 2 Lite and 2.1 - the plain "Nano Banana 2" was gone, and
// asking for it by name picked whichever came first. The newest is the highest version number that is not a Lite model,
// read from Flow's own menu, so a later 2.2 or 3 is picked with no code change.
export const LATEST_IMAGE_MODEL = "latest";
const LEGACY_IMAGE_MODEL = /^\s*(nano banana( 2)?|latest)?\s*$/i;
export function newestNanoBanana(names: string[]): number {
  const version = (n: string) => /nano banana\s+(\d+(?:\.\d+)*)/i.exec(n)?.[1]?.split(".").map(Number);
  let best = -1;
  names.forEach((n, i) => {
    const v = version(n);
    if (!v || /\blite\b/i.test(n)) return;
    const b = best < 0 ? undefined : version(names[best])!;
    const newer = !b || v.some((x, k) => x !== (b[k] ?? 0) && v.slice(0, k).every((y, j) => y === (b[j] ?? 0)) && x > (b[k] ?? 0));
    if (newer) best = i;
  });
  return best;
}

async function pickModel(page: Page, model: string): Promise<void> {
  const button = page.getByRole("button", { name: "Select model family" });
  const latest = model === LATEST_IMAGE_MODEL;
  // The nine image ratios added in December (21:9, 3:2, 5:4, 4:1, 8:1, 2:3, 4:5, 1:4, 1:8): on 2.1 picking one removes
  // the model menu, and Pro or 2 Lite switch to 2.1 (mapped 2026-12-06). Nano Banana 3 keeps its menu with all 14.
  if (!(await button.isVisible().catch(() => false))) {
    const shown = (await settingsTrigger(page).innerText().catch(() => "")).replace(/\s+/g, " ");
    if (latest || shown.toLowerCase().includes(model.toLowerCase())) return;
    throw new Error(`Flow offers no model choice with this aspect ratio (it uses ${shown.match(/Nano Banana [\w.]+/)?.[0] ?? "a fixed model"}), so "${model}" cannot be used.`);
  }
  if (!latest && (await button.innerText()).toLowerCase().includes(model.toLowerCase())) return;
  await button.click();
  const items = page.getByRole("menuitem");
  await items.first().waitFor({ state: "visible", timeout: 5000 });
  const names = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  const index = latest ? newestNanoBanana(names) : names.findIndex((n) => n.toLowerCase().includes(model.toLowerCase()));
  const shown = (await button.innerText()).replace(/\s+/g, " ");
  if (index < 0 || (latest && shown.includes(names[index]))) {
    // Nothing to change (already the newest, or no numbered Nano Banana here at all): close the menu, pick nothing.
    await page.keyboard.press("Escape");
    await clearBackdrops(page);
    if (index < 0 && !latest) throw new Error(`Model "${model}" not found. Available here: ${names.join(", ")}`);
    return;
  }
  await items.nth(index).click();
  await pause(page, 700);
}

// Omni 1.1 Flash (gone from Flow on 2026-12-05) had 4s/6s/8s/10s radios. Omni 1.2 Flash has a "Length" slider: an
// <input type=range> 0..12 that reads "Length 3 Sec" .. "Length 15 Sec" in the popover. The slider's own value is not
// in seconds, so it is moved by keys from its first step and the popover's own "<N> Sec" text is checked.
async function pickDuration(page: Page, seconds: number): Promise<void> {
  const slider = page.getByRole("slider", { name: "Length" });
  if (!(await slider.isVisible().catch(() => false))) return pickRadio(page, `${seconds}s`);
  const pane = page.locator(".cdk-overlay-pane:has(.credit-cost-label)").last();
  const shown = async () => Number(/Length\s*(\d+)\s*Sec/i.exec(await pane.innerText().catch(() => ""))?.[1] ?? NaN);
  await slider.focus();
  await page.keyboard.press("Home");
  await pause(page, 300);
  const min = await shown();
  const steps = Number(await slider.getAttribute("max")) - Number(await slider.getAttribute("min"));
  if (Number.isNaN(min) || seconds < min || seconds > min + steps) {
    throw new Error(`This model's clips run ${Number.isNaN(min) ? "a different range" : `${min} to ${min + steps} s`}; ${seconds} s is not one of them.`);
  }
  for (let i = 0; i < seconds - min; i++) await page.keyboard.press("ArrowRight");
  await pause(page, 500);
  if ((await shown()) !== seconds) throw new Error(`Flow's length slider did not land on ${seconds} s (it shows ${await shown()} s).`);
}

// Applies the scene settings and returns the credit cost Flow quotes for them.
// One Escape does not always shut the settings popover (2026-10-30: it stayed open after a run and its credit label
// swallowed the next click on the prompt box, so flow_character timed out). Check it is gone, and try again.
async function closeSettings(page: Page): Promise<void> {
  const popover = page.locator(".cdk-overlay-pane:has(.credit-cost-label)");
  for (let i = 0; i < 3; i++) {
    if (!(await popover.count())) return;
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    await page.keyboard.press("Escape");
    await pause(page, 400);
  }
  if (await popover.count()) await page.getByRole("button", { name: "Settings trigger" }).click({ timeout: 5000 }).catch(() => undefined);
}

async function applySettings(page: Page, job: Job, direct = false): Promise<number> {
  const s = job.params;
  const framesMode = Boolean(s.first_frame || s.last_frame);
  await openSettings(page);
  // With a direct command (agent-first layout) the command already chose image/video and frames/ingredients.
  if (!direct) {
    await pickRadio(page, s.type === "image" ? "Image" : "Video");
    if (s.type === "video") await pickRadio(page, framesMode ? "Frames" : "Ingredients");
  }
  // Model before shape: on Nano Banana 2.1 a new shape (21:9 ...) hides the model menu, which would leave a job on 2.1
  // when the newest (Nano Banana 3 since 2026-12-08) keeps every shape and its menu.
  const model = s.type === "image" && LEGACY_IMAGE_MODEL.test(s.model ?? "") ? LATEST_IMAGE_MODEL : s.model;
  if (model) await pickModel(page, model);
  if (s.aspect_ratio) await pickAspect(page, s.aspect_ratio);
  if (s.type === "video" && s.resolution) await pickRadio(page, new RegExp(`^${s.resolution}`));
  if (s.type === "video" && s.duration) await pickDuration(page, s.duration);
  await pickRadio(page, `x${s.variants ?? 1}`);
  await pause(page, 600);
  const costText = await page.getByRole("link", { name: QUOTE_LINK }).first().innerText();
  const cost = parseQuotedCredits(costText);
  await closeSettings(page);
  if (Number.isNaN(cost)) throw new Error(`Could not read the credit cost from Flow ("${costText}").`);
  return cost;
}

// The quote is a link "<N> credits". Low balances add an "Add AI credits" banner link that the old /credits?$/ also matched.
export const QUOTE_LINK = /^\d[\d,]*\s+credits?$/;

const ASSET_PREFIX = "asset:";

// Waits for THIS upload by its own name until Flow has finished processing it (its picture carries a media id), so
// a half-processed upload can never be taken for the next generation's result.
async function waitForUpload(page: Page, name: string, timeoutMs: number): Promise<void> {
  const tile = page.locator(`flow-grid-tile-container[aria-label="${name.replace(/"/g, '\\"')}"]:has([data-media-id])`);
  await tile
    .first()
    .waitFor({ state: "attached", timeout: timeoutMs })
    .catch(() => {
      throw new Error(`Flow did not finish processing the upload "${name}" within ${Math.round(timeoutMs / 1000)}s.`);
    });
  await pause(page, 1000);
}

// Uploads under a unique filename so the asset can be picked unambiguously afterwards.
// "asset:<name>" refers to something already in the Flow project (image, video, character) and skips the upload.
export async function uploadAsset(page: Page, job: Job, file: string, label: string): Promise<string> {
  if (file.startsWith(ASSET_PREFIX)) return file.slice(ASSET_PREFIX.length).trim();
  if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  const name = `fm-${job.id}-${label}${extname(file).toLowerCase()}`;
  const staged = join(mkdtempSync(join(tmpdir(), "flow-mcp-")), name);
  stageCopy(file, staged);
  await scrollToTop(page);
  const menu = page.getByRole("button", { name: "Add media menu" });
  const chooser = page.waitForEvent("filechooser", { timeout: 15_000 });
  chooser.catch(() => {});
  if (await menu.isVisible().catch(() => false)) {
    await menu.click();
    await page.getByRole("menuitem", { name: "Upload", exact: true }).click();
  } else {
    // Agent-first layout: no Add media menu; the ingredients picker has "Upload media" (mapped 2026-12-16). Only the
    // agent and /image, /video have that picker (/animate does not), so uploads happen before a command is picked.
    const ingredients = page.getByRole("button", { name: "Add ingredients to the prompt box" });
    if (!(await ingredients.isVisible().catch(() => false))) {
      // A command chip left by the previous job hides the button: /animate has no ingredients picker. Seen 2026-12-17:
      // an agent batch started right after an /animate clip waited 8 s for the button and failed; the rerun worked.
      await useCommand(page, null).catch(() => {});
      await dismissOverlays(page).catch(() => {});
    }
    await ingredients.click({ timeout: 15_000 });
    await page.getByRole("button", { name: "Upload media", exact: true }).click({ timeout: 8000 });
  }
  await (await chooser).setFiles(staged);
  await waitForUpload(page, name, 90_000);
  // The picker can stay open over the composer after an upload.
  if (await page.getByRole("button", { name: "Upload media", exact: true }).isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    await pause(page, 600);
  }
  return name;
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Options read "<name>", "<name> Image|Video|Avatar" or "<voice> <description>", so match on the leading name.
const optionByName = (list: Locator, name: string) =>
  list.getByRole("option", { name: new RegExp(`^${escapeRe(name)}`, "i") }).first();

// The frame pickers attach on click; the ingredients picker only previews and needs "Add to prompt".
// Option names are "<asset name>" or "<asset name> Image|Video", so match on the prefix.
export async function attachAsset(page: Page, opener: Locator, assetName: string): Promise<void> {
  const list = page.getByRole("listbox", { name: "Asset list" });
  const all = page.getByRole("tab", { name: "All", exact: true });
  const shows = (l: Locator, ms: number) => l.waitFor({ state: "visible", timeout: ms }).then(() => true, () => false);
  // Twice on 2026-10-09 (a character, then an uploaded still) the click on the opener produced no picker at all, and
  // the job died waiting for it. It never reproduced when replayed, so it was something transient in the way - most
  // likely the upload menu still closing. Like the settings popover, the picker gets three tries, with Escape in
  // between to clear whatever caught the click. The Start/End frame pickers have no tabs, hence list OR All tab.
  let opened = false;
  for (let attempt = 0; attempt < 3 && !opened; attempt++) {
    if (attempt) {
      await page.keyboard.press("Escape");
      await pause(page, 800);
    }
    await opener.click();
    opened = await Promise.race([shows(list, 5000), shows(all, 5000)]);
  }
  if (!opened) throw new Error(`Flow's media picker did not open (three tries) while attaching "${assetName}". Nothing was generated.`);
  // The picker reopens on whichever tab was used last (Characters, after a character), so start from All each time.
  if ((await all.isVisible().catch(() => false)) && (await all.getAttribute("aria-selected")) !== "true") {
    await all.click();
    await pause(page, 1000);
  }
  await list.waitFor({ state: "visible", timeout: 10_000 });
  let option = optionByName(list, assetName);
  // Voices, characters and avatars live behind their own tabs, so look there when "All" does not have it.
  if (!(await option.isVisible().catch(() => false))) {
    for (const tab of ["Voices", "Characters", "Avatars", "Uploads"]) {
      const t = page.getByRole("tab", { name: tab, exact: true });
      if (!(await t.isVisible().catch(() => false))) continue;
      await t.click();
      await pause(page, 1200);
      option = optionByName(list, assetName);
      if (await option.isVisible().catch(() => false)) break;
    }
  }
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await option.click();
  const add = page.getByRole("button", { name: "Add to prompt", exact: true });
  if (await add.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false)) await add.click().catch(() => {});
  await list.waitFor({ state: "hidden", timeout: 10_000 });
  await pause(page, 500);
}

// The composer's prompt box. A Tool opened beside the grid keeps its own "Tool Builder" box alive in the page
// (flow-applet-keep-alive, seen 2026-12-06), so a bare ".ProseMirror" can match two boxes; the composer is the one
// inside the project page.
export const composerBox = (page: Page) => page.locator("flow-project-page flow-prompt-box .ProseMirror").first();

// Select-all then Backspace. In the agent-first prompt box select-all + Delete leaves the text where it was
// (2026-12-16, as in the character editor); Backspace clears it and keeps a direct command's chip.
async function clearPrompt(page: Page): Promise<void> {
  await composerBox(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
}

async function typePrompt(page: Page, prompt: string): Promise<void> {
  const box = composerBox(page);
  await clearPrompt(page);
  await box.click();
  // Enter submits in Flow, so the prompt goes in as a single line.
  await page.keyboard.type(prompt.replace(/\s*\n+\s*/g, " ").trim(), { delay: 8 });
  await pause(page, 500);
}

export type DownloadQuality = "original" | "upscaled";

export async function downloadMedia(page: Page, mediaId: string, targetStem: string, quality: DownloadQuality = "original"): Promise<string[]> {
  // A tile that has just finished rendering is still settling and the grid re-renders around it, so give it a moment.
  await scrollToTop(page);
  await pause(page, 2500);
  const tile = mediaTile(page, mediaId);
  await tile.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {
    throw new Error(
      `The finished file is in Flow but could not be found again in the grid${mediaId.startsWith("title:") ? ` (looked for "${mediaId.slice(6)}")` : ""}. ` +
        `Nothing is lost: flow_download fetches it by its title without spending credits again.`,
    );
  });
  // Grab the title NOW, while the id still resolves, so the download can re-find this exact tile later even if the
  // virtualised grid unmounts and remounts it between steps.
  const title = (await tile.getAttribute("aria-label").catch(() => null)) ?? undefined;
  return downloadTile(page, tileByIdOrTitle(page, mediaId, title), targetStem, quality);
}

type TileResolver = () => Promise<Locator>;

// Re-finds the tile on every attempt instead of trusting one handle that may have been unmounted by the virtual grid:
// by id first, then by title. NOT a confirmed root cause for the post-generation download failures - the failure has
// never reproduced on a settled tile - but it removes one whole class of staleness, and the menu dump below is what
// will actually explain the next one. An empty "Untitled Scene" placeholder holds no media and its menu has no
// Download, so :has([src]) makes sure we never grab one by title.
function tileByIdOrTitle(page: Page, id: string, title?: string): TileResolver {
  return async () => {
    const byId = mediaTile(page, id);
    if (await byId.count()) return byId;
    if (title) {
      const byTitle = page.locator(`flow-grid-tile-container[aria-label="${title.replace(/"/g, '\\"')}"]:has([src])`).first();
      if (await byTitle.count()) return byTitle;
    }
    throw new Error(
      `The finished tile is no longer in the grid${title ? ` ("${title}")` : ""}. The media is still in Flow: flow_download fetches it without spending credits again.`,
    );
  };
}

const downloadDir = () => getConfig().downloadsDir;

// Playwright keeps a download in a per-connection temp file it can delete from under us; pointing Chrome itself at a
// directory we own makes the bytes ours the moment they land.
async function useOwnDownloadDir(page: Page): Promise<void> {
  const dir = downloadDir();
  mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: dir, eventsEnabled: true }).catch(() => {});
}

// Chrome's own Downloads folder, where files land whenever the override above has been reset out from under us.
const SYSTEM_DOWNLOADS = join(homedir(), "Downloads");

// Everything already sitting in either folder, so a new arrival can be told apart from what was there before.
function downloadsNow(): Set<string> {
  const seen = new Set<string>();
  for (const dir of [downloadDir(), SYSTEM_DOWNLOADS]) if (existsSync(dir)) for (const f of readdirSync(dir)) seen.add(`${dir}/${f}`);
  return seen;
}

// Waits for a file to finish arriving in our download directory and returns it.
async function waitForDownloadedFile(page: Page, before: Set<string>, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let stable: { path: string; size: number } | undefined;
  while (Date.now() < deadline) {
    // Every quarter second: an image is there in well under a second, and a size that held still across two checks
    // still proves Chrome has finished writing it.
    await pause(page, 250);
    // Both places: ours, and Chrome's own folder for when the override has been reset behind our back.
    const candidates: string[] = [];
    for (const dir of [downloadDir(), SYSTEM_DOWNLOADS]) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        if (before.has(`${dir}/${f}`) || f.endsWith(".crdownload") || f.startsWith(".")) continue;
        candidates.push(join(dir, f));
      }
    }
    for (const path of candidates) {
      const size = statSync(path).size;
      if (stable?.path === path && stable.size === size && size > 0) return path;
      stable = { path, size };
    }
  }
  throw new Error("Flow started the download but no file arrived in either the tool's folder or ~/Downloads.");
}

// Flow reveals a tile's controls on a genuine pointer move, so the mouse is driven to the tile itself.
export async function hoverTile(page: Page, tile: Locator, settleMs = 900): Promise<void> {
  // Centre the tile: scrolled only "into view" it can sit at the bottom edge under the prompt box and the agent's reply
  // card, so the pointer lands on those and the tile's buttons never show (a 22-image batch stopped on image 11 that
  // way, 2026-12-16).
  await tile.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" })).catch(() => tile.scrollIntoViewIfNeeded());
  await pause(page, 250);
  const box = await tile.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await pause(page, settleMs);
  } else {
    await tile.hover();
    await pause(page, settleMs);
  }
}

// Chrome's "allowAndName" writes each download under a bare id with NO extension, so there is nothing to copy from
// the filename and everything was landing as .mp4 - including stills, which arrived as clip-01.mp4. Read the first
// bytes instead and name the file after what it actually is.
export function extensionOf(file: string): string {
  const head = Buffer.alloc(12);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ".jpeg";
  if (head[0] === 0x89 && head.subarray(1, 4).toString("latin1") === "PNG") return ".png";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  if (head.subarray(4, 8).toString("latin1") === "ftyp") return ".mp4";
  if (head.subarray(0, 4).toString("latin1") === "GIF8") return ".gif";
  // Flow hands back a ZIP when one tile holds several takes (a generation made at x2-x4): the takes come bundled.
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return ".zip";
  // Anything else is unknown. Naming it .mp4 (the old fallback) made two ZIPs look like broken videos and broke a cut.
  return ".bin";
}

// Unpacks a multi-take ZIP into <stem>.mp4, <stem>-v2.mp4, ... - the same names a multi-variant generation gets - so
// every take is usable instead of one unplayable archive. The ZIP is kept beside them, renamed, in case it is wanted.
function unpackTakes(zip: string, targetStem: string): string[] {
  const work = mkdtempSync(join(tmpdir(), "flow-takes-"));
  const takes = extractZip(zip, work).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const out: string[] = [];
  for (const [i, path] of takes.entries()) {
    const dest = `${targetStem}${i ? `-v${i + 1}` : ""}${extensionOf(path)}`;
    renameSync(path, dest);
    out.push(dest);
  }
  renameSync(zip, `${targetStem}-takes.zip`);
  if (!out.length) throw new Error("Flow sent a ZIP with nothing usable inside it.");
  return out;
}

// ---- Collections: the whole batch in ONE download (mapped live 2026-11-07, the user's idea) ----------------------
// Left menu "Library" -> `Create collection` adds an entry to list "Collections" with a textbox "Rename item".
// Cmd+click (Ctrl elsewhere - not checked on a PC) selects grid tiles (an inner ".selected"); dragging one of them
// with the key still held drops the whole selection on a collection entry. That MOVES the images out of All media
// into the collection, which also shows in the grid as a <flow-collection-tile>. In the collection's own view
// (/project/<id>/collection/<uuid>) the top bar's `More options` has `Download collection`: one ZIP of the originals,
// each named "<title with _>_<first 8 characters of its media id>.jpg". 1 image came down in 1.2 s.
const SELECT_KEY = process.platform === "darwin" ? "Meta" : "Control";

export class CollectionError extends Error {}

const collectionEntry = (page: Page, name: string) =>
  page.getByRole("list", { name: "Collections" }).getByRole("button", { name, exact: true });

async function ensureCollection(page: Page, name: string): Promise<Locator> {
  const entry = collectionEntry(page, name);
  if (await entry.isVisible().catch(() => false)) return entry;
  if (await entry.count().catch(() => 0)) {
    // It exists but the Library section is folded away.
    await page.getByRole("button", { name: "Toggle library" }).click({ timeout: 4000 }).catch(() => {});
    await leaveSideMenu(page);
    await pause(page, 600);
    if (await entry.isVisible().catch(() => false)) return entry;
  }
  const create = page.getByRole("button", { name: "Create collection" });
  if (!(await create.isVisible().catch(() => false)))
    throw new CollectionError('Flow\'s left-hand menu shows no "Create collection" button, so the images could not be gathered into one download.');
  await create.click({ timeout: 5000 });
  const box = page.getByRole("textbox", { name: "Rename item" }).first();
  await box.waitFor({ state: "visible", timeout: 8000 }).catch(() => {
    throw new CollectionError("Flow made a collection but offered no name box for it.");
  });
  await box.fill(name);
  await box.press("Enter");
  await leaveSideMenu(page);
  await pause(page, 1000);
  if (!(await entry.isVisible().catch(() => false))) throw new CollectionError(`The new collection "${name}" does not show in Flow's left-hand menu.`);
  return entry;
}

const isSelected = (tile: Locator) => tile.locator(".selected").count().then((n) => n > 0, () => false);

async function selectClick(page: Page, tile: Locator): Promise<void> {
  await tile.scrollIntoViewIfNeeded().catch(() => {});
  const box = await tile.boundingBox();
  if (!box) return;
  // Upper middle of the tile: clear of the hover buttons in the corners and the title along the bottom.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.4);
  await pause(page, 120);
  await page.keyboard.down(SELECT_KEY);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(SELECT_KEY);
  await pause(page, 220);
}

// Selects exactly these tiles (anything selected before is let go first) and returns the last one selected, which is
// on screen and becomes the drag handle.
async function selectTiles(page: Page, ids: string[]): Promise<string | undefined> {
  for (const tile of await page.locator("flow-grid-tile-container:has(.selected)").all()) {
    const id = await tile.evaluate((t, js) => (eval(js) as (t: Element) => string | undefined)(t), TILE_ID_JS).catch(() => undefined);
    if (!id || !ids.includes(id)) await selectClick(page, tile);
  }
  await scrollToTop(page);
  const left = new Set(ids);
  let last: string | undefined;
  for (let step = 0; step < 200 && left.size; step++) {
    for (const id of [...left]) {
      const tile = mediaTile(page, id);
      if (!(await tile.count())) continue;
      if (!(await isSelected(tile))) await selectClick(page, tile);
      if (await isSelected(tile)) {
        left.delete(id);
        last = id;
      }
    }
    if (!left.size) break;
    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = before + el.clientHeight * 0.8;
      return el.scrollTop > before;
    });
    if (!moved) break;
    await pause(page, 700);
  }
  // The handle has to be on screen for the drag.
  if (last) await mediaTile(page, last).scrollIntoViewIfNeeded().catch(() => {});
  return last;
}

async function dragSelectionTo(page: Page, handle: string, entry: Locator): Promise<void> {
  const tile = await mediaTile(page, handle).boundingBox();
  const target = await entry.boundingBox();
  if (!tile || !target) throw new CollectionError("The images or the collection were not on screen for the drag.");
  const x = tile.x + tile.width / 2;
  const y = tile.y + tile.height * 0.4;
  await page.mouse.move(x, y);
  await page.keyboard.down(SELECT_KEY);
  await page.mouse.down();
  await page.mouse.move(x + 8, y + 8, { steps: 4 });
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 20 });
  await pause(page, 500);
  await page.mouse.up();
  await page.keyboard.up(SELECT_KEY);
  await pause(page, 1500);
}

// Media ids inside the open collection view (small, but walked like the grid in case it is long).
async function idsInView(page: Page): Promise<Set<string>> {
  const ids = new Set<string>();
  await scrollToTop(page);
  for (let step = 0; step < 100; step++) {
    for (const id of await mediaIds(page)) ids.add(id);
    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = before + el.clientHeight * 0.8;
      return el.scrollTop > before;
    });
    if (!moved) break;
    await pause(page, 600);
  }
  return ids;
}

async function openCollection(page: Page, name: string): Promise<void> {
  await ensureProjectGrid(page);
  const entry = await ensureCollection(page, name);
  await entry.click({ timeout: 5000 });
  await leaveSideMenu(page);
  await page.waitForURL(/\/collection\//, { timeout: 15_000 }).catch(() => {
    throw new CollectionError(`Flow did not open the collection "${name}".`);
  });
  await pause(page, 2500);
}

// In the collection's own view: top bar More options -> Download collection -> one ZIP.
async function downloadOpenCollection(page: Page, timeoutMs: number): Promise<string> {
  await useOwnDownloadDir(page);
  await page.mouse.move(2, 2); // no tile toolbar may be showing: tiles have their own "More options"
  // Flow hides its top bar once the grid is scrolled, and counting the collection scrolls it.
  await scrollToTop(page);
  await pause(page, 600);
  const before = downloadsNow();
  // The top bar's own button: in <flow-media-grid-controls> since Flow's agent-centric layout (mapped 2026-12-16; it was
  // <flow-more-options-menu> before). Every tile in the collection also carries a hidden "More options", and .first()
  // picked one of those once the collection held 20 (click timed out), so the lookup stays scoped to the top bar.
  await page
    .locator("flow-media-grid-controls, flow-more-options-menu")
    .getByRole("button", { name: "More options", exact: true })
    .first()
    .click({ timeout: 8000 });
  const item = page.getByRole("menuitem", { name: "Download collection" });
  if (!(await item.waitFor({ state: "visible", timeout: 6000 }).then(() => true, () => false))) {
    await page.keyboard.press("Escape").catch(() => {});
    throw new CollectionError('The collection\'s menu has no "Download collection".');
  }
  await item.click();
  const zip = await waitForDownloadedFile(page, before, timeoutMs).catch(() => {
    throw new CollectionError("Flow was asked for the collection's ZIP but no file arrived.");
  });
  if (extensionOf(zip) !== ".zip") throw new CollectionError(`Flow's collection download was not a ZIP (${extensionOf(zip)}).`);
  return zip;
}

// Unpacks a collection ZIP. With `wanted`, each image is saved as its stem (matched by the media id in its name);
// without, every image keeps its own name. Returns the saved files and the ids that were not in the ZIP.
function unpackCollection(zip: string, dir: string, wanted?: { id: string; stem: string }[]): { files: string[]; saved: Map<string, string> } {
  const work = mkdtempSync(join(tmpdir(), "flow-collection-"));
  try {
    const entries = extractZip(zip, work);
    const files: string[] = [];
    const saved = new Map<string, string>();
    if (!wanted) {
      mkdirSync(dir, { recursive: true });
      for (const p of entries) {
        const dest = join(dir, basename(p, extname(p)).replace(/[^\w.-]+/g, "_") + extensionOf(p));
        copyFileSync(p, dest);
        files.push(dest);
      }
      return { files, saved };
    }
    const byId = new Map<string, string>();
    for (const p of entries) {
      const tag = basename(p, extname(p)).match(/_([0-9a-f]{8})$/)?.[1];
      if (tag) byId.set(tag, p);
    }
    for (const w of wanted) {
      const p = byId.get(w.id.slice(0, 8));
      if (!p) continue;
      const dest = `${w.stem}${extensionOf(p)}`;
      copyFileSync(p, dest);
      files.push(dest);
      saved.set(w.id, dest);
    }
    return { files, saved };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(zip, { force: true });
  }
}

// Moves these grid images into the collection `name` and fetches them all in one ZIP, each saved as its stem.
// Never falls back to another way of downloading (the user's rule: a failed step stops and says so): it throws a
// CollectionError naming where the images are.
export async function collectAndDownload(page: Page, job: Job | undefined, name: string, wanted: { id: string; stem: string }[]): Promise<Map<string, string>> {
  try {
    return await collectAndDownloadOnce(page, job, name, wanted);
  } catch (err) {
    // Any failure in here (a Playwright timeout included) is a download problem, never a reason to generate again.
    if (err instanceof CollectionError) throw err;
    await ensureProjectGrid(page).catch(() => {});
    throw new CollectionError(`Gathering the images into the collection "${name}" stopped: ${(err as Error).message.split("\n")[0]}`);
  }
}

async function collectAndDownloadOnce(page: Page, job: Job | undefined, name: string, wanted: { id: string; stem: string }[]): Promise<Map<string, string>> {
  const ids = wanted.map((w) => w.id);
  let inside = new Set<string>();
  // A collection made earlier in this batch may already hold some of them (they are no longer in All media then).
  await ensureProjectGrid(page);
  if (await collectionEntry(page, name).count().catch(() => 0)) {
    await openCollection(page, name);
    inside = await idsInView(page);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const todo = ids.filter((id) => !inside.has(id));
    if (!todo.length) break;
    await ensureProjectGrid(page);
    const entry = await ensureCollection(page, name);
    if (job) step(job, `selecting ${todo.length} image(s) for the collection`);
    const handle = await selectTiles(page, todo);
    if (!handle) throw new CollectionError(`None of the ${todo.length} image(s) could be selected in Flow's grid.`);
    if (job) step(job, `moving ${todo.length} image(s) into the collection "${name}"`);
    await dragSelectionTo(page, handle, entry);
    await openCollection(page, name);
    // the collection page lists images moved in during this visit only after a fresh load (same cause as the ZIP)
    await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
    await page.locator("flow-grid-tile-container").first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    await pause(page, 2000);
    inside = await idsInView(page);
  }
  if (!page.url().includes("/collection/")) {
    await openCollection(page, name);
    inside = await idsInView(page);
  }
  const notMoved = ids.filter((id) => !inside.has(id));
  if (notMoved.length) {
    await ensureProjectGrid(page).catch(() => {});
    throw new CollectionError(
      `${notMoved.length} of ${ids.length} image(s) would not go into the collection "${name}"; they are still in All media. ` +
        `Nothing was downloaded one by one instead.`,
    );
  }
  // Flow builds the ZIP in the page from the images it has loaded, and one that has only just arrived can be left out
  // (2026-11-07: 1 of 2 missing, both there on the next try). So the ZIP is checked against the list and the
  // collection downloaded again for whatever is missing.
  // Which image becomes which file, written down first: if the download stops, downloadCollection can still name
  // every file after its scene instead of Flow's title.
  writeManifest(name, wanted);
  const saved = new Map<string, string>();
  let pending = wanted;
  const here = page.url();
  for (let attempt = 0; attempt < 4 && pending.length; attempt++) {
    // The collection page only lists images moved in during this visit once it is loaded afresh: without a reload
    // its ZIP held 8 of 20 three times running; after one, all 20.
    if (attempt) await pause(page, attempt * 5000);
    await page.goto(inEnglish(here), { waitUntil: "domcontentloaded" });
    await page.locator("flow-grid-tile-container").first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
    await pause(page, 2500);
    if (job) step(job, `downloading the collection "${name}" as one ZIP${attempt ? ` (again, for ${pending.length} missing)` : ""}`);
    const zip = await downloadOpenCollection(page, 60_000 + ids.length * 3000);
    for (const [id, file] of unpackCollection(zip, "", pending).saved) saved.set(id, file);
    pending = pending.filter((w) => !saved.has(w.id));
  }
  await ensureProjectGrid(page).catch(() => {});
  if (pending.length)
    throw new CollectionError(`The collection "${name}" downloaded 4 times, but ${pending.length} of ${ids.length} image(s) were never in its ZIP.`);
  return saved;
}

const manifestFile = (name: string) => join(getActiveAccountPaths().collectionsDir, `${name.replace(/[^\w.-]+/g, "_")}.json`);

function writeManifest(name: string, wanted: { id: string; stem: string }[]): void {
  const target = manifestFile(name);
  const old = existsSync(target) ? (JSON.parse(readFileSync(target, "utf8")) as { id: string; stem: string }[]) : [];
  const merged = [...old.filter((o) => !wanted.some((w) => w.id === o.id)), ...wanted];
  writeFileAtomic(target, JSON.stringify(merged, null, 1), 0o600, true);
}

// The whole collection in one ZIP. A collection made by an image batch is saved under the batch's scene names (its
// manifest says which image is which scene) in the batch's own folder; any other collection keeps Flow's titles in
// `dir`.
export async function downloadCollection(name: string, dir: string): Promise<string[]> {
  const page = await requireFlowProject();
  await openCollection(page, name);
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await pause(page, 3000);
  const zip = await downloadOpenCollection(page, 300_000);
  const manifest = existsSync(manifestFile(name)) ? (JSON.parse(readFileSync(manifestFile(name), "utf8")) as { id: string; stem: string }[]) : undefined;
  const out = unpackCollection(zip, dir, manifest);
  await ensureProjectGrid(page).catch(() => {});
  return out.files;
}

// Flow titles clips itself and happily reuses a title: two takes of the same scene both came back as "Woman climbing
// granite wall", which makes a clip impossible to identify by name and cost real time tonight. Renaming each finished
// tile to our own scene name fixes it at the source - the user's suggestion, and the right one.
// Returns undefined when the tile now carries `title`, otherwise why it does not, for the job's note.
async function renameTile(page: Page, tile: Locator, title: string): Promise<string | undefined> {
  try {
    // isVisible() answers at once whatever timeout it is given, and a tile that has only just finished is still being
    // re-mounted by the grid, so its toolbar can take a moment. Wait for the button, and move the pointer again once.
    const more = tile.getByRole("button", { name: "More options" });
    const shows = () => more.waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false);
    await hoverTile(page, tile);
    if (!(await shows())) {
      await page.mouse.move(0, 0);
      await hoverTile(page, tile);
    }
    // Some just-finished tiles never show their hover bar (2026-12-18, about 1 image in 3; a right-click opened no Flow
    // menu either). Best effort: the download still works, and the note says the title was kept.
    if (!(await shows())) return "its More options button never showed";
    await more.click();
    const rename = page.getByRole("menuitem", { name: "Rename", exact: true });
    if (!(await rename.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false))) {
      const offered = (await page.getByRole("menuitem").allInnerTexts().catch(() => [])).map((t) => t.replace(/\s+/g, " ").trim());
      await page.keyboard.press("Escape");
      return `its menu had no Rename (${offered.join(", ") || "empty"})`;
    }
    await rename.click();
    await pause(page, 1200);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(title, { delay: 8 });
    await page.keyboard.press("Enter");
    await pause(page, 1500);
    const named = page.locator(`flow-grid-tile-container[aria-label="${title.replace(/"/g, '\\"')}"]`);
    return (await named.count()) ? undefined : "Flow kept its own title after Rename";
  } catch (err) {
    await page.keyboard.press("Escape").catch(() => {});
    return String((err as Error).message ?? err).split("\n")[0].slice(0, 160);
  }
}

export async function downloadTile(page: Page, target: Locator | TileResolver, targetStem: string, quality: DownloadQuality): Promise<string[]> {
  await useOwnDownloadDir(page);
  const resolve: TileResolver = typeof target === "function" ? target : async () => target;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const tile = await resolve();
      const before = downloadsNow();
      // Flow only shows a tile's toolbar for a real pointer move over it - Playwright's hover() does not trigger it.
      // The toolbar's "More options" beats a right-click, which can land on the <video> and raise Chrome's own menu.
      await hoverTile(page, tile, 250);
      const more = tile.getByRole("button", { name: "More options" });
      // isVisible() answers at once whatever timeout it is given, so wait for the button itself.
      if (await more.waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false)) await more.click();
      else await tile.click({ button: "right" });
      const download = page.getByRole("menuitem", { name: "Download", exact: true });
      if (!(await download.isVisible({ timeout: 8000 }).catch(() => false))) {
        // Saying what Flow actually offered turns "locator timed out" into something that explains itself next time.
        const items = await page.locator('[role="menuitem"]').evaluateAll((ms) => ms.map((m) => (m.textContent ?? "").replace(/\s+/g, " ").trim()));
        throw new Error(items.length ? `Flow's tile menu has no Download item. It offered: ${items.join(" | ")}` : "Flow's tile menu did not open.");
      }
      await download.click({ timeout: 10_000 });
      // Size submenu: "720p Original size" / "1K Original size", or the best upscale the plan allows.
      const original = page.getByRole("menuitem", { name: /original/i }).first();
      if (await original.waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false)) {
        const upscaled = page.locator('[role="menuitem"]:not([aria-disabled="true"]):not([disabled])').filter({ hasText: /upscaled/i }).first();
        const wanted = quality === "upscaled" && (await upscaled.isVisible().catch(() => false)) ? upscaled : original;
        await wanted.click();
      }
      // Upscales are rendered on demand, so they can take minutes to appear.
      const file = await waitForDownloadedFile(page, before, quality === "upscaled" ? 600_000 : 180_000);
      const kind = extensionOf(file);
      let saved: string[];
      if (kind === ".zip") saved = unpackTakes(file, targetStem);
      else {
        const target = `${targetStem}${kind}`;
        renameSync(file, target);
        saved = [target];
      }
      await page.keyboard.press("Escape");
      await scrollToTop(page);
      return saved;
    } catch (err) {
      lastError = err;
      await page.keyboard.press("Escape").catch(() => {});
      await pause(page, 2000);
    }
  }
  throw lastError;
}

// The left-hand "Project navigation" (All media, Images, Videos, Characters...). Its Collapse button (a setting Flow
// keeps for every project) turns it into a strip of icons with no labels, and getByText("Characters") then found
// nothing visible. Each item's text holds its icon name and its label whether or not the label shows, so it is found by
// label in both states. (Why the menu used to vanish altogether: see leaveSideMenu.)
async function clickProjectNav(page: Page, item: string): Promise<boolean> {
  // Agent-first layout: the media kinds (All media, Images, Videos, Characters, Scenes, Uploads) are buttons in the
  // grid's "Media filters" group, not in the left menu (mapped 2026-12-16). A pressed filter is left as it is.
  const filter = page.getByRole("group", { name: "Media filters" }).getByRole("button", { name: item, exact: true });
  if (await filter.isVisible().catch(() => false)) {
    if ((await filter.getAttribute("aria-pressed").catch(() => null)) !== "true") {
      await filter.click({ timeout: 5000 });
      await pause(page, 800);
    }
    return true;
  }
  const button = page
    .getByRole("navigation", { name: "Project navigation" })
    .locator("button, a")
    .filter({ hasText: new RegExp(`${item}\\s*$`) })
    .first();
  if (!(await button.isVisible().catch(() => false))) return false;
  await button.click({ timeout: 5000 });
  await leaveSideMenu(page);
  return true;
}

// The left-hand menu is a Material drawer, and Escape shuts it whenever the keyboard focus is inside it. Clicking
// "All media" left the focus there, so the very next Escape (dismissOverlays runs before almost every step) shut the
// menu for the rest of the session: the user's menu vanished, "All media" was hidden from then on, and each later click
// on it waited out Playwright's 30 s default (traced with DEBUG=pw:api, 2026-10-13). Take the focus out first.
async function leaveSideMenu(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const focused = document.activeElement as HTMLElement | null;
      if (focused?.closest("mat-sidenav")) focused.blur();
    })
    .catch(() => {});
}
async function openProjectNav(page: Page, item: string): Promise<void> {
  if (await clickProjectNav(page, item)) return;
  // A page load shows the menu again in whatever state the user keeps it, and changes nothing about that choice.
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await pause(page, 3000);
  if (!(await clickProjectNav(page, item))) throw new Error(`Flow's left-hand menu is not showing, so "${item}" could not be opened. Show the menu in the Flow window and try again.`);
}

// All media: through the left-hand menu when it shows. When it does not (collapsed and scrolled away), the top bar's
// Filter menu does the same job: nothing ticked, newest first. `thorough` (the start of a job) checks that menu; a
// plain grid scan does not, so a hidden menu costs nothing.
async function showAllMedia(page: Page, thorough = false): Promise<void> {
  if (await clickProjectNav(page, "All media").catch(() => false)) return;
  const filter = page.getByRole("button", { name: "Filtering and sorting options" });
  if (!thorough || !(await filter.isVisible().catch(() => false))) return;
  await filter.click({ timeout: 5000 }).catch(() => {});
  await pause(page, 600);
  const menu = page.locator(".cdk-overlay-container");
  if (await menu.locator("input[type=checkbox]:checked").count().catch(() => 0)) {
    await page.getByRole("button", { name: "Clear all filters" }).click({ timeout: 4000 }).catch(() => {});
    await pause(page, 600);
  }
  // New tiles must come first: everything that finds a fresh result looks at the top of the grid.
  const newest = menu.locator("label", { hasText: /^\s*Newest\s*$/ }).locator("input[type=radio]");
  if ((await newest.count().catch(() => 0)) && !(await newest.first().isChecked().catch(() => true))) {
    await newest.first().click({ force: true, timeout: 4000 }).catch(() => {});
    await pause(page, 600);
  }
  await page.keyboard.press("Escape");
  await clearBackdrops(page);
}

export async function ensureProjectGrid(page: Page): Promise<void> {
  await dismissOverlays(page);
  const root = page.url().match(/^https?:\/\/.*?\/project\/[0-9a-f-]{36}/)?.[0];
  // Compared by path: an address ending in ?hl=en is already the grid.
  if (root && new URL(page.url()).pathname !== new URL(root).pathname) {
    await page.goto(inEnglish(root), { waitUntil: "domcontentloaded" });
    await pause(page, 2500);
  }
  await showAllMedia(page, true);
  await closeAgentPanel(page);
  await pause(page, 800);
  await scrollToTop(page);
}

// Drives one generation in the Flow tab and returns the downloaded file paths.
export async function runGeneration(job: Job): Promise<string[]> {
  const page = await requireFlowProject();
  const s = job.params;

  await ensureProjectGrid(page);
  await closeAgentPanel(page);
  const direct = await isAgentFirst(page);
  if (!direct) await setAgentMode(page, false);
  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();

  // Flow's composer offers Frames OR Ingredients, never both: a clip with first/last frames cannot also carry
  // reference images. The frames already pin the look, so the references are dropped and the job says so.
  const framesMode = s.type === "video" && Boolean(s.first_frame || s.last_frame);
  if (framesMode && s.reference_images?.length) {
    job.note = [job.note, `first/last frames were set, so ${s.reference_images.length} reference image(s) were skipped — Flow allows one or the other.`]
      .filter(Boolean)
      .join(" · ");
    s.reference_images = [];
  }
  // Agent-first layout: files are uploaded before the command is picked, since /animate has no upload button.
  const uploaded = new Map<string, string>();
  const upload = async (file: string, label: string) => uploaded.get(label) ?? uploadAsset(page, job, file, label);
  if (direct) {
    await useCommand(page, null);
    const files: [string | undefined, string][] = [[s.first_frame, "start"], [s.last_frame, "end"], ...(s.reference_images ?? []).map((r, i): [string, string] => [r, `ref${i + 1}`])];
    for (const [file, label] of files) if (file) uploaded.set(label, await uploadAsset(page, job, file, label));
    await useCommand(page, s.type === "image" ? "image" : framesMode ? "animate" : "video");
  }

  job.credits = await applySettings(page, job, direct);
  await evaluatePreSubmitCredits({
    cost: job.credits,
    maxCredits: s.max_credits,
    // readCredits presses Escape to close the account panel; with a direct command picked that is not known to be safe,
    // so the agent-first route relies on the quote, the "Add AI credits" UI and a disabled Start instead.
    readBalance: () => (direct ? Promise.resolve(undefined) : readCredits(page).catch(() => undefined)),
    hasInsufficientUi: () => hasInsufficientCreditsUi(page),
  });

  if (s.first_frame) {
    await attachAsset(page, page.getByRole("button", { name: "Start", exact: true }), await upload(s.first_frame, "start"));
  }
  if (s.last_frame) {
    await attachAsset(page, page.getByRole("button", { name: "End", exact: true }), await upload(s.last_frame, "end"));
  }
  for (const [i, ref] of (s.reference_images ?? []).entries()) {
    const name = await upload(ref, `ref${i + 1}`);
    await attachAsset(page, page.getByRole("button", { name: "Add ingredients to the prompt box" }), name);
  }
  const wanted = (s.reference_images ?? []).length;
  if (wanted) {
    const attached = await page.getByRole("button", { name: "Ingredient" }).count();
    if (attached < wanted) throw new Error(`Only ${attached} of ${wanted} reference image(s) attached in Flow; nothing was generated.`);
  }

  await typePrompt(page, s.prompt);
  const start = page.getByRole("button", { name: "Start generation" });
  if (!(await start.isEnabled())) {
    if (await hasInsufficientCreditsUi(page)) {
      const creditsRemaining = await readCredits(page).catch(() => undefined);
      throw new CreditExhaustedError({
        requiredCost: job.credits,
        creditsRemaining,
        reason: "Flow disabled Start generation due to insufficient credits.",
      });
    }
    throw new Error("Flow's Start generation button is disabled; the prompt or inputs were not accepted.");
  }
  await scrollToTop(page);
  const before = await mediaIds(page);
  await start.click();

  const variants = s.variants ?? 1;
  const fresh = await waitForNewMedia(page, before, variants, s.type === "image" ? IMAGE_TIMEOUT_MS : VIDEO_TIMEOUT_MS, job, s.type === "image" ? "image" : "video");
  job.progress = undefined;

  mkdirSync(s.output_dir, { recursive: true });
  const files: string[] = [];
  for (const [i, id] of fresh.entries()) {
    const label = fresh.length > 1 ? `${s.file_stem}-v${i + 1}` : s.file_stem;
    // Flow names clips itself and reuses those names, so two takes of one scene come back identically titled and
    // neither can be found by name afterwards. Renaming each finished tile to the scene's own file stem makes every
    // later lookup - download, continue, assemble - unambiguous. Best effort: a failed rename must not lose the clip.
    const newTitle = `${basename(s.output_dir)}-${label}`;
    // A tile that has only just finished is still being re-mounted by the grid and its toolbar never opens (the same
    // settle downloadMedia does); renamed straight away, every tile kept Flow's own title (2026-12-18).
    await scrollToTop(page);
    await pause(page, 2500);
    await mediaTile(page, id).waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
    const notRenamed = await renameTile(page, mediaTile(page, id), newTitle);
    const renamed = !notRenamed;
    job.note = [job.note, renamed ? `renamed in Flow to ${newTitle}` : `not renamed in Flow (${notRenamed})`].filter(Boolean).join(" · ");
    await pause(page, 800);
    const stem = join(s.output_dir, label);
    // A video at rest has no media id, so it is tracked by its title - which the rename just changed. Looking for the
    // old title failed every such download after 30 s ("locator.waitFor: Timeout 30000ms exceeded ... aria-label=
    // <the prompt>", reported by a user, 2026-10-15) while the clip sat finished and renamed in Flow.
    const handle = renamed && id.startsWith("title:") ? `title:${newTitle}` : id;
    files.push(...(await downloadMedia(page, handle, stem, s.download_quality)));
    await pause(page, 1500);
  }
  return files;
}

export interface FlowAsset {
  name: string;
  kind: "image" | "video" | "scene";
  id?: string;
}

// Walks the virtualised grid from the top and collects every tile it passes. Recycled tiles sometimes have no
// media id yet, so entries are keyed by title and the id is filled in from whichever pass saw it.
export async function scanGrid(page: Page, stopAt?: (assets: FlowAsset[]) => boolean): Promise<FlowAsset[]> {
  await dismissOverlays(page);
  await showAllMedia(page);
  await pause(page, 600);
  await scrollToTop(page);
  const seen = new Map<string, FlowAsset>();
  for (let step = 0; step < 200; step++) {
    const batch = await page.evaluate(
      (js) =>
        [...document.querySelectorAll("flow-grid-tile-container")].map((t) => ({
          name: t.getAttribute("aria-label") ?? "",
          // A scene (several clips on one timeline) is its own tile type; lumping it in with images made it look
          // like a still in the Library and download as a ZIP of loose clips.
          kind: t.querySelector("flow-scene-tile") ? ("scene" as const) : t.querySelector("flow-video-tile") ? ("video" as const) : ("image" as const),
          id: (eval(js) as (t: Element) => string | undefined)(t),
          // A collection sits in the grid as a tile of its own (2026-11-07). It is not media, and its thumbnail
          // changes whenever something is added, so it would pass for a brand-new image.
          collection: !!t.querySelector("flow-collection-tile"),
        })),
      TILE_ID_JS,
    );
    for (const a of batch) {
      if (!a.name || a.collection) continue;
      const known = seen.get(a.name);
      if (!known) seen.set(a.name, a);
      else if (!known.id && a.id) known.id = a.id;
    }
    if (stopAt?.([...seen.values()])) break;
    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = before + el.clientHeight * 0.8;
      return el.scrollTop > before;
    });
    if (!moved) break;
    await pause(page, 700);
  }
  return [...seen.values()];
}

// Characters live in their own left-nav section. With none yet, Flow shows a template chooser instead, so only
// entries that actually carry a character thumbnail count.
export async function listCharacters(): Promise<string[]> {
  const page = await requireFlowProject();
  await dismissOverlays(page);
  await openProjectNav(page, "Characters");
  await pause(page, 2500);
  const names = await page.evaluate(() =>
    [...document.querySelectorAll("flow-character-tile")].map((t) => (t as HTMLElement).innerText.replace(/\s+/g, " ").trim()).filter(Boolean),
  );
  await ensureProjectGrid(page).catch(() => {});
  // Strip Material icon ligatures Flow renders as text ("accessibility_new", "person") and its own avatar.
  return [...new Set(names.map((n) => n.replace(/\b(accessibility_new|person|movie|image|videocam|mic)\b/g, "").replace(/\s+/g, " ").trim()))].filter(
    (n) => n && n !== "Me",
  );
}

// A run that stopped half-way leaves Flow inside a character's editor, where the project navigation is gone. Done keeps
// whatever is on screen - leaving any other way could drop a finished edit - and then the grid is put back.
async function leaveCharacterEditor(page: Page): Promise<void> {
  if (/\/character(\/|$)/.test(new URL(page.url()).pathname)) {
    await page.getByRole("button", { name: /^Done( editing)?$/ }).first().click({ timeout: 5000 }).catch(() => {});
    await page.waitForURL((u) => !/\/character/.test(u.pathname), { timeout: 10_000 }).catch(() => {});
  }
  await ensureProjectGrid(page).catch(() => {});
}

// The portrait's own toolbar (Download image, Delete image) sits invisible with pointer events off until a real pointer
// moves over the picture - the same rule as grid tiles - so a plain click lands on the image and times out. That, plus
// Playwright's download event, is why an edit that worked never reached disk (2026-10-02). Point at the picture, then
// download through the same watched folders as every other file.
async function savePortrait(page: Page, name: string): Promise<string> {
  await useOwnDownloadDir(page);
  const dir = getActiveAccountPaths().castDir;
  mkdirSync(dir, { recursive: true });
  const picture = page.getByRole("img", { name: "Generated character image" }).first();
  const button = page.getByRole("button", { name: "Download image", exact: true });
  const before = downloadsNow();
  let pressed = false;
  for (let attempt = 0; attempt < 3 && !pressed; attempt++) {
    await hoverTile(page, picture);
    pressed = await button.click({ timeout: 4000 }).then(
      () => true,
      () => false,
    );
  }
  if (!pressed) throw new Error("Flow never showed the portrait's Download image button");
  const file = await waitForDownloadedFile(page, before, 90_000);
  const portrait = join(dir, `${name.replace(/[^\w.-]+/g, "_")}${extensionOf(file)}`);
  renameSync(file, portrait);
  return portrait;
}

// Opens an existing character and restyles its portrait in place (Nano Banana, free) instead of making a new one.
// Without a change it only saves the character's current portrait: for a look changed by hand in Flow, or an edit whose
// portrait never reached disk.
export async function editCharacter(name: string, change?: string, job?: Job): Promise<{ name: string; portrait?: string; note?: string }> {
  const page = await requireFlowProject();
  await leaveCharacterEditor(page);
  await dismissOverlays(page);
  await openProjectNav(page, "Characters");
  await pause(page, 2500);

  const card = page.locator("flow-character-tile").filter({ hasText: name }).first();
  if (!(await card.isVisible().catch(() => false))) throw new Error(`No character called "${name}". Use flow_characters to list them.`);
  await card.scrollIntoViewIfNeeded();
  await card.click();
  await page.waitForURL(/\/character\/[0-9a-f-]{36}/, { timeout: 20_000 });
  await pause(page, 2000);

  if (change) {
    const portraitImg = page.getByRole("img", { name: "Generated character image" }).first();
    const before = await portraitImg.getAttribute("src").catch(() => null);

    const box = page.locator(".ProseMirror").last();
    await box.click();
    await page.keyboard.press("ControlOrMeta+a");
    // Delete leaves a full selection standing in this editor; Backspace clears it (mapped 2026-10-02).
    await page.keyboard.press("Backspace");
    // The character editor always draws a wide 16:9 picture (1376x768), whatever shape the portrait was. Told only "make
    // his coat red", it filled the frame with three Pips side by side (2026-10-02), so every edit pins a single figure.
    const told = `${change.replace(/\s*\n+\s*/g, " ").trim().replace(/[.\s]*$/, ".")} Exactly one ${name} in the picture: never add copies of ${name} or extra poses side by side.`;
    await page.keyboard.type(told, { delay: 8 });
    await pause(page, 600);
    const start = page.getByRole("button", { name: "Start generation" });
    if (!(await start.isEnabled())) throw new Error("Flow did not accept the change (Start generation stayed disabled).");
    await start.click();

    const deadline = Date.now() + 4 * 60_000;
    for (;;) {
      await pause(page, 3000);
      const now = await portraitImg.getAttribute("src").catch(() => null);
      const pct = (await page.locator("main").first().innerText()).match(/\d+%/)?.[0];
      if (job) job.progress = pct;
      if (now && now !== before && !pct) break;
      if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to redraw the character.");
    }
    if (job) job.progress = undefined;
  }

  // From here on the edit is done in Flow. A failed download must never throw that away, so it becomes a note instead.
  let portrait: string | undefined;
  let note: string | undefined;
  try {
    portrait = await savePortrait(page, name);
  } catch (err) {
    note = `${change ? `${name} was changed in Flow, but the new` : "The"} portrait could not be saved (${err instanceof Error ? err.message : String(err)}). Call flow_character_edit with just the name to save it.`;
  }

  await leaveCharacterEditor(page);
  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();
  return { name, portrait, note };
}

export async function listAssets(): Promise<FlowAsset[]> {
  const page = await requireFlowProject();
  // From a scene, clip or character view the grid is not on screen, and the scan found nothing at all (2026-10-12:
  // a scene open in Flow listed as "no scenes"). Go back to the project's All media first.
  await ensureProjectGrid(page);
  const assets = await scanGrid(page);
  await scrollToTop(page);
  return assets;
}

// Downloads media that already exists in the project, matched by (the start of) its title.
export async function downloadAsset(name: string, targetStem: string, quality: DownloadQuality): Promise<string[]> {
  const page = await requireFlowProject();
  await ensureProjectGrid(page);
  const matches = (a: FlowAsset) => a.name.toLowerCase().startsWith(name.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) throw new Error(`No asset whose title starts with "${name}". Use flow_assets to list titles.`);
  if (found.kind === "scene") return downloadScene(page, found, targetStem);
  return downloadTile(page, tileOf(page, found), targetStem, quality);
}

// Moves one item in the open project to Flow's Trash. Flow keeps it there with Restore and Delete permanently, so this
// is recoverable - and it never deletes permanently. Flow asks NO confirmation (mapped 2026-10-01: the tile menu's
// "Move to trash" removes the tile at once), so whoever calls this must confirm with the user first. Matching is by
// EXACT title, and an ambiguous title is refused: Flow reuses titles, and trashing the wrong one is the worst outcome.
// How many tiles carry this exact title. scanGrid keeps one entry per title (the virtual grid shows the same tile again
// as it scrolls), so it can never see two items with the same name: trashAsset's "two share it" guard never fired,
// and Flow's agent reuses titles freely (three "Red fox sitting in snow" in one test, 2026-10-18). Images are told apart
// by their media ids; id-less videos only when two of them are on screen together.
async function countTitled(page: Page, name: string): Promise<number> {
  await scrollToTop(page);
  const ids = new Set<string>();
  let together = 0;
  for (let step = 0; step < 200; step++) {
    const found = await page.evaluate(
      ([js, title]) => {
        const idOf = eval(js) as (t: Element) => string | undefined;
        return [...document.querySelectorAll("flow-grid-tile-container")].filter((t) => t.getAttribute("aria-label") === title).map((t) => idOf(t) ?? "");
      },
      [TILE_ID_JS, name] as const,
    );
    together = Math.max(together, found.length);
    for (const id of found) if (id && !id.startsWith("title:")) ids.add(id);
    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = before + el.clientHeight * 0.8;
      return el.scrollTop > before;
    });
    if (!moved) break;
    await pause(page, 500);
  }
  await scrollToTop(page);
  return Math.max(ids.size, together);
}

export async function trashAsset(name: string): Promise<{ trashed: string }> {
  const page = await requireFlowProject();
  await ensureProjectGrid(page);
  const same = (await scanGrid(page)).filter((a) => a.name === name);
  if (!same.length) throw new Error(`Nothing in the open project is called "${name}".`);
  const copies = await countTitled(page, name);
  if (copies > 1) throw new Error(`${copies} items are called "${name}", so it isn't clear which one to trash. Rename one in Flow first.`);
  // Scan again, stopping on the tile so it stays mounted in the virtual grid (no scrollToTop before acting on it).
  await scanGrid(page, (seen) => seen.some((a) => a.name === name));
  const tile = tileOf(page, same[0]);
  await hoverTile(page, tile);
  await tile.getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Move to trash", exact: true }).click();
  await pause(page, 2000);
  if (await tile.count()) throw new Error(`"${name}" is still in the project - Flow did not move it to Trash.`);
  await scrollToTop(page);
  return { trashed: name };
}

// A scene's tile menu downloads a ZIP of its loose clips, which is not what anyone wants. The whole scene comes out as
// ONE stitched file from inside the scene view: open the scene, press "Download scene", and Flow shows "Exporting your
// scene..." before the file arrives (a 29 s scene took a few seconds). The user showed this route; verified 2026-10-01.
// Nothing may be pressed while it exports - an Escape here cancelled an earlier attempt.
async function downloadScene(page: Page, scene: FlowAsset, targetStem: string): Promise<string[]> {
  await useOwnDownloadDir(page);
  const tile = tileOf(page, scene);
  await hoverTile(page, tile);
  const box = await tile.boundingBox();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  else await tile.click();
  await page.waitForURL(/\/scene\//, { timeout: 30_000 });
  await pause(page, 3000);
  const before = downloadsNow();
  await page.getByRole("button", { name: "Download scene", exact: true }).click();
  const file = await waitForDownloadedFile(page, before, 600_000);
  const target = `${targetStem}${extensionOf(file)}`;
  renameSync(file, target);
  await page.getByRole("button", { name: "Back button to go to previous page" }).click().catch(() => {});
  await pause(page, 2000);
  await ensureProjectGrid(page).catch(() => {});
  return [target];
}

export interface CharacterParams {
  name: string;
  image?: string;
  describe?: string;
  aspect_ratio?: string;
  personality?: string;
  voice?: string;
}

// Creates a reusable Flow character from an image (local file, or "asset:<title>" already in the project).
// Afterwards it can be attached to any scene as reference "asset:<character name>".
// What each character looks like, so scenes can hold Flow to the same design instead of letting it redraw.
// Kept on disk so a restarted server still knows the cast.
const loadLooks = (): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(getActiveAccountPaths().charactersFile, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
};
export const characterLook = (name: string): string | undefined => loadLooks()[name.toLowerCase()];
export function forgetCharacter(name: string): void {
  const all = loadLooks();
  if (!(name.toLowerCase() in all)) return;
  delete all[name.toLowerCase()];
  writeFileAtomic(getActiveAccountPaths().charactersFile, JSON.stringify(all, null, 2), 0o600, true);
}
export function rememberCharacter(name: string, look: string): void {
  const all = { ...loadLooks(), [name.toLowerCase()]: look.trim() };
  writeFileAtomic(getActiveAccountPaths().charactersFile, JSON.stringify(all, null, 2), 0o600, true);
}

export async function createCharacter(c: CharacterParams, job?: Job): Promise<{ name: string; url: string; portrait?: string }> {
  const page = await requireFlowProject();
  // A description generates the portrait first (free image), then the character is built from that picture.
  let portrait: string | undefined;
  if (!c.image) {
    if (!c.describe) throw new Error("Pass either an image or a description for the character.");
    if (job) job.progress = "drawing the character";
    const dir = getActiveAccountPaths().castDir;
    const made = await runGeneration({
      ...(job ?? ({ id: "char", status: "running", portable: false, files: [], attempts: 1, createdAt: "" } as unknown as Job)),
      files: [],
      params: {
        prompt: c.describe,
        type: "image",
        max_credits: 0,
        aspect_ratio: (c.aspect_ratio as "3:4") ?? "3:4",
        output_dir: dir,
        file_stem: c.name.replace(/[^\w.-]+/g, "_"),
      },
    } as Job);
    portrait = made[0];
    c = { ...c, image: portrait };
  }
  const image = c.image!;
  const projectUrl = page.url();
  await dismissOverlays(page);
  await scrollToTop(page);

  const opened = await openProjectNav(page, "Characters").then(() => true, () => false);
  if (!opened) {
    // Agent-first layout, empty project: there is no Characters filter until the project holds media (mapped
    // 2026-12-16), but the creation page has its own address.
    const root = projectUrl.match(/^https:\/\/[^/]+\/project\/[0-9a-f-]{36}/)?.[0];
    if (!root) throw new Error("Open a Flow project first: no project is showing, so Characters could not be opened.");
    await page.goto(inEnglish(`${root}/character`), { waitUntil: "domcontentloaded" });
  }
  await pause(page, 1500);
  // With no characters yet Flow jumps straight to the creation page.
  const create = page.getByRole("button", { name: "New character" });
  if (await create.isVisible().catch(() => false)) await create.click();
  // The address may end in ?hl=en (see inEnglish).
  await page.waitForURL(/\/character(\?|$)/, { timeout: 15_000 });

  if (image.startsWith(ASSET_PREFIX)) {
    const title = image.slice(ASSET_PREFIX.length).trim();
    await page.getByRole("button", { name: "Add from project", exact: true }).click();
    const list = page.getByRole("listbox", { name: "Asset list" });
    await list.waitFor({ state: "visible", timeout: 10_000 });
    let option = optionByName(list, title);
    if (!(await option.isVisible().catch(() => false))) {
      await page.getByRole("tab", { name: "Uploads" }).click();
      await pause(page, 1000);
      option = optionByName(list, title);
    }
    if (!(await option.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape");
      throw new Error(`No image titled "${title}" in the Flow project. Use flow_assets to list titles.`);
    }
    await option.click();
    await page.getByRole("button", { name: "Add media", exact: true }).click();
  } else {
    if (!existsSync(image)) throw new Error(`File not found: ${image}`);
    const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
    await page.getByRole("button", { name: "Upload", exact: true }).click();
    await (await chooser).setFiles(image);
  }
  await page.waitForURL(/\/character\/[0-9a-f-]{36}/, { timeout: 90_000 });
  const url = page.url();

  const name = page.getByRole("textbox", { name: "Character name" });
  await name.waitFor({ state: "visible", timeout: 15_000 });
  await name.fill(c.name);
  await name.press("Enter");
  if (c.personality) await page.getByRole("textbox", { name: "Character personality" }).fill(c.personality);

  if (c.voice) {
    await page.getByRole("button", { name: "Select a voice" }).click();
    const voices = page.getByRole("listbox", { name: "Asset list" });
    await voices.waitFor({ state: "visible", timeout: 10_000 });
    const option = optionByName(voices, c.voice);
    if (!(await option.isVisible().catch(() => false))) {
      const available = (await voices.getByRole("option").allInnerTexts()).map((t) => t.split("\n").filter((l) => l && l !== "voice_selection").join(" - "));
      await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
      throw new Error(`Voice "${c.voice}" not found. Character was created without a voice. Available: ${available.join("; ")}`);
    }
    await option.click();
    // "Customize performance" would turn this into generating a new voice (preview + save); stock voices only.
    await page.getByRole("button", { name: "Add to character", exact: true }).click();
    await pause(page, 1000);
  }

  // Flow labels this "Done editing" or just "Done" depending on the panel state.
  await page.getByRole("button", { name: /^Done( editing)?$/ }).first().click();
  await page.waitForURL((u) => !/\/character/.test(u.pathname), { timeout: 15_000 }).catch(() => page.goto(inEnglish(projectUrl)));
  await pause(page, 1000);
  // Flow drops the new character into the composer; leave the composer empty for the next job.
  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();
  await showAllMedia(page);
  if (c.describe) rememberCharacter(c.name, c.describe);
  return { name: c.name, url, portrait };
}

const EDIT_TIMEOUT_MS = 10 * 60_000;

// Video-to-video edit in Flow's edit view ("make it sunset", "remove the cup"). Flow shows no quote here, so the
// cost is measured from the balance instead (a 4 s Omni clip cost 20 credits). The result is a new tile.
export async function runEdit(job: Job): Promise<string[]> {
  const page = await requireFlowProject();
  const s = job.params;
  const title = s.edit_asset!;

  await ensureProjectGrid(page);
  const balance = await readCredits(page).catch(() => undefined);
  if (balance === 0 || (await hasInsufficientCreditsUi(page))) {
    throw new CreditExhaustedError({
      creditsRemaining: balance,
      reason: "Insufficient credits to run video edit.",
    });
  }
  // New tiles always appear at the top, so the "before" snapshot is taken there, ahead of the search: scrolling
  // back to the top after the scan would unmount the tile we are about to click (the grid is virtualised).
  const before = await mediaIds(page);
  const matches = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase().startsWith(title.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) throw new Error(`No video whose title starts with "${title}". Use flow_assets to list titles.`);

  const tile = tileOf(page, found);
  await tile.scrollIntoViewIfNeeded();
  await tile.click();
  await page.waitForURL(/\/edit\//, { timeout: 20_000 });
  await pause(page, 2500);

  const box = page.locator(".ProseMirror").last();
  await box.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
  const prompt = s.prompt.replace(/\s*\n+\s*/g, " ").trim();
  await page.keyboard.type(prompt, { delay: 8 });
  await pause(page, 600);
  const start = page.getByRole("button", { name: "Start generation" });
  if (!(await start.isEnabled())) {
    if (await hasInsufficientCreditsUi(page)) {
      const creditsRemaining = await readCredits(page).catch(() => undefined);
      throw new CreditExhaustedError({
        creditsRemaining,
        reason: "Flow disabled Start generation on edit due to insufficient credits.",
      });
    }
    throw new Error("Flow did not accept the edit prompt (Start generation stayed disabled).");
  }
  await start.click();

  // Progress shows as "NN% <prompt>" inside the edit view and disappears when the edit is ready.
  const deadline = Date.now() + EDIT_TIMEOUT_MS;
  let seenProgress = false;
  for (;;) {
    await pause(page, 3000);
    const text = await page.locator("main").first().innerText();
    const pct = text.match(/(\d+)%/)?.[0];
    job.progress = pct;
    if (pct) seenProgress = true;
    else if (seenProgress) break;
    const failure = text.split("\n").find((l) => FAILURE_TEXT.test(l) && !l.includes(prompt));
    if (!pct && failure && Date.now() > deadline - EDIT_TIMEOUT_MS + 15_000) {
      if (classifyTileFailure(failure) === "credit_exhausted") {
        const creditsRemaining = await readCredits(page).catch(() => undefined);
        throw new CreditExhaustedError({ creditsRemaining, reason: failure.slice(0, 300) });
      }
      throw new Error(`Flow reported a failed edit: ${failure.slice(0, 300)}`);
    }
    if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to finish the edit.");
  }
  job.progress = undefined;

  await page.getByRole("button", { name: "Back button to go to previous page" }).click();
  await pause(page, 2500);
  await ensureProjectGrid(page);
  const fresh = await waitForNewMedia(page, before, 1, 90_000, undefined, "video");
  mkdirSync(s.output_dir, { recursive: true });
  const saved = await downloadMedia(page, fresh[0], join(s.output_dir, s.file_stem), s.download_quality);
  const after = await readCredits(page).catch(() => undefined);
  if (balance !== undefined && after !== undefined) job.credits = balance - after;
  return saved;
}

// Flow's Extend (mapped and run live 2026-11-24): in the clip's scene editor, the `Add clip` button after the timeline
// clip opens a menu with "Extend"; the prompt box becomes "What happens next?", and the `Settings trigger` opens an
// "Extend Length" slider (3-10, value = seconds) with a quote. Flow adds the new seconds to the SAME clip and the same
// grid tile (no new tile), so the finished file is that tile downloaded again: 3 s + 3 s came back as one 6.0 s clip
// with a seamless join. Escape with no menu open leaves the editor, so popovers are closed by clicking their trigger.
export async function runExtend(job: Job): Promise<string[]> {
  const page = await requireFlowProject();
  const s = job.params;
  const title = s.extend_asset!;
  const seconds = s.duration ?? 8;

  await ensureProjectGrid(page);
  await closeAgentPanel(page);
  await setAgentMode(page, false);
  const matches = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase().startsWith(title.toLowerCase());
  const found = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!found) throw new Error(`No video whose title starts with "${title}". Use flow_assets to list titles.`);
  const tile = tileOf(page, found);
  await tile.scrollIntoViewIfNeeded();
  await tile.click();
  await page.waitForURL(/\/edit\//, { timeout: 20_000 });
  await pause(page, 2500);

  const total = async () => /Total duration:?\s*(\d+):(\d+):(\d+)/.exec(await page.locator("main").first().innerText())?.slice(1).map(Number);
  const before = await total();
  const leave = async () => {
    const exit = page.getByRole("button", { name: "Exit extend mode" });
    if (await exit.isVisible().catch(() => false)) await exit.click().catch(() => {});
    await page.getByRole("button", { name: "Back button to go to previous page" }).click().catch(() => {});
    await pause(page, 2000);
  };

  await page.getByRole("button", { name: "Add clip" }).last().click();
  await page.getByRole("menuitem", { name: /Extend/ }).click({ timeout: 8000 });
  const box = page.getByRole("textbox", { name: "What happens next?" });
  await box.waitFor({ state: "visible", timeout: 10_000 });

  // Length and quote. The slider's value is the length in seconds.
  const trigger = page.getByRole("button", { name: "Settings trigger" });
  await trigger.click();
  const slider = page.getByRole("slider", { name: "Extend Length" });
  await slider.waitFor({ state: "visible", timeout: 8000 });
  // One Escape closes this popover (checked live); with nothing open, Escape would leave the editor, so only then.
  const closePopover = async () => {
    if (!(await slider.isVisible().catch(() => false))) return;
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    await page.keyboard.press("Escape");
    await slider.waitFor({ state: "hidden", timeout: 4000 }).catch(() => {});
  };
  const min = Number(await slider.getAttribute("min"));
  const max = Number(await slider.getAttribute("max"));
  if (seconds < min || seconds > max) {
    await closePopover();
    await leave();
    throw new Error(`Flow extends by ${min} to ${max} s at a time; ${seconds} s is outside that. Nothing was generated.`);
  }
  await slider.focus();
  await page.keyboard.press("Home");
  for (let i = 0; i < seconds - min; i++) await page.keyboard.press("ArrowRight");
  await pause(page, 500);
  const quote = await page.getByRole("link", { name: QUOTE_LINK }).first().innerText();
  const cost = parseQuotedCredits(quote);
  const landed = Number(await slider.inputValue());
  await closePopover();
  await pause(page, 400);
  if (landed !== seconds) {
    await leave();
    throw new Error(`Flow's Extend Length slider did not land on ${seconds} s (it shows ${landed} s). Nothing was generated.`);
  }
  if (Number.isNaN(cost)) {
    await leave();
    throw new Error(`Could not read the credit cost from Flow ("${quote}"). Nothing was generated.`);
  }
  try {
    // No balance read here: readCredits presses Escape, and Escape with no menu open leaves the editor.
    await evaluatePreSubmitCredits({
      cost,
      maxCredits: s.max_credits,
      readBalance: () => Promise.resolve(undefined),
      hasInsufficientUi: () => hasInsufficientCreditsUi(page),
    });
  } catch (err) {
    await leave();
    throw err;
  }
  job.credits = cost;

  await box.click();
  await page.keyboard.type(s.prompt.replace(/\s*\n+\s*/g, " ").trim(), { delay: 8 });
  await pause(page, 600);
  const start = page.getByRole("button", { name: "Start generation" });
  if (!(await start.isEnabled())) {
    const broke = await hasInsufficientCreditsUi(page);
    await leave();
    if (broke) throw new CreditExhaustedError({ requiredCost: cost, reason: "Flow disabled Start generation for the extension due to insufficient credits." });
    throw new Error("Flow did not accept the extension prompt (Start generation stayed disabled). Nothing was generated.");
  }
  await start.click();

  // While it renders the timeline clip carries the class `is-extend-generating` and the view shows "NN%".
  const generating = page.locator(".timeline-contents .is-extend-generating");
  const deadline = Date.now() + EDIT_TIMEOUT_MS;
  let seen = false;
  for (;;) {
    await pause(page, 3000);
    const busy = (await generating.count()) > 0;
    const text = await page.locator("main").first().innerText();
    const pct = text.match(/(\d+)%/)?.[0];
    job.progress = pct;
    if (busy || pct) seen = true;
    else if (seen) break;
    else if (Date.now() > deadline - EDIT_TIMEOUT_MS + 20_000) {
      const failure = text.split("\n").find((l) => FAILURE_TEXT.test(l));
      throw new Error(`Flow did not start the extension${failure ? `: ${failure.slice(0, 300)}` : "."} Check the clip in Flow before trying again.`);
    }
    if (Date.now() > deadline) throw new Error("Timed out waiting for Flow to finish the extension. Check the clip in Flow before trying again: it may still finish and be charged.");
  }
  job.progress = undefined;
  const after = await total();
  const secs = (t?: number[]) => (t ? t[0] * 60 + t[1] : NaN);
  if (before && after && !(secs(after) > secs(before))) {
    const failure = (await page.locator("main").first().innerText()).split("\n").find((l) => FAILURE_TEXT.test(l));
    await page.getByRole("button", { name: "Back button to go to previous page" }).click().catch(() => {});
    throw new Error(`Flow finished but the clip did not get longer (still ${secs(before)} s)${failure ? `: ${failure.slice(0, 300)}` : ""}.`);
  }

  await page.getByRole("button", { name: "Back button to go to previous page" }).click();
  await pause(page, 2500);
  mkdirSync(s.output_dir, { recursive: true });
  return downloadAsset(found.name, join(s.output_dir, s.file_stem), s.download_quality ?? "original");
}

// The agent session panel hides the composer, so a toggle attempted underneath it does nothing at all. Leaving agent
// mode on then breaks the NEXT job, which expects the plain composer - a free character build failed that way. So this
// confirms the toggle actually landed rather than assuming the click worked.
export async function setAgentMode(page: Page, on: boolean): Promise<void> {
  // Agent-first layout: no switch. "On" = no direct command (the prompt goes to the agent); "off" is whatever command
  // the caller picks next, so there is nothing to do here.
  await closeAgentPanel(page);
  if (await isAgentFirst(page)) {
    if (on) await useCommand(page, null);
    return;
  }
  const agent = agentToggle(page);
  // Playwright says why a click did not land ("<div ...> intercepts pointer events", "element is not visible"); keep
  // that, so a failure names what was in the way instead of guessing.
  let why = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    await clearBackdrops(page);
    await closeAgentSettings(page);
    await closeAgentPanel(page);
    const pressed = await agentPressed(page);
    if (pressed === on) return;
    // No switch anywhere: a composer that only generates directly is already "off"; it can never be turned on.
    if (pressed === undefined) {
      if (!on && (await settingsTrigger(page).isVisible().catch(() => false))) return;
      if (attempt === 2) throw new Error(`Flow shows no Flow Agent switch on this page, so Agent mode cannot be switched ${on ? "on" : "off"}.`);
      await pause(page, 1500);
      continue;
    }
    await agent.click({ timeout: 8000 }).catch((err: Error) => {
      const lines = err.message.split("\n").map((l) => l.trim());
      why = (lines.find((l) => /intercepts pointer events|not visible|not enabled|detached|not stable/.test(l)) ?? lines[0]).slice(0, 200);
    });
    await pause(page, 1500);
  }
  if ((await agentPressed(page)) !== on) {
    throw new Error(`Could not switch Agent mode ${on ? "on" : "off"}${why ? ` (${why})` : "; the click landed but the toggle did not change"}.`);
  }
}

// "Never" lets the agent generate without asking; it is switched back to "Always" as soon as the batch ends.
export async function setAgentSettings(page: Page, confirm: "Always" | "Never", imageAspect?: string): Promise<void> {
  // Scoped to the prompt box: Flow added a second "Settings" button to the top bar ("View settings", seen 2026-10-13),
  // and an unscoped lookup matched both and failed every agent batch.
  // Renamed "Settings" -> "Agent settings" on 2026-11-21; either name works.
  await clearBackdrops(page);
  // Agent-first layout: "Agent settings, Standard" (the mode is in the name) opens a popover, dialog "Agent settings".
  const name = /^(Agent settings|Settings)(,|$)/;
  // Classic layout: the button sits in flow-base-prompt-box (the lookup proven before); agent-first: in the project's
  // own flow-prompt-box (scoped to the project page, so a docked Tool's prompt box is never picked).
  const classicButton = page.locator("flow-base-prompt-box").getByRole("button", { name }).first();
  await ((await classicButton.isVisible().catch(() => false))
    ? classicButton
    : page.locator("flow-project-page flow-prompt-box").getByRole("button", { name }).first()
  ).click();
  try {
    // Classic: the settings replace the composer inside flow-agent-panel. Agent-first: the popover holds the confirm
    // radios ("Always Agent will ask...", "Never ...") and the Image defaults button, which opens Flow's Settings dialog.
    const panel = page.locator("flow-agent-panel, [role=dialog]").filter({ has: page.getByRole("radio", { name: /^(Always|Never)/ }) }).first();
    const choice = panel.getByRole("radio", { name: new RegExp(`^${confirm}`) });
    await choice.waitFor({ state: "visible", timeout: 8000 });
    if (!(await choice.isChecked().catch(() => false))) {
      // Bare radio inputs can refuse a direct click (their label takes the pointer); the label text is what a person clicks.
      await choice.click({ timeout: 4000 }).catch(() => panel.getByText(confirm, { exact: true }).first().click({ timeout: 4000 }));
    }
    if (imageAspect) {
      // Aspect, outputs and model live in the "Image defaults" sub-panel, and every change saves by itself.
      const defaults = panel.getByRole("button", { name: /^Image defaults/ });
      if (await defaults.isVisible().catch(() => false)) {
        await defaults.click();
        await page.getByRole("heading", { name: "Image defaults" }).waitFor({ state: "visible", timeout: 8000 });
      }
      const sub = page.locator("flow-agent-panel, [role=dialog]").filter({ has: page.getByRole("heading", { name: "Image defaults" }) }).first();
      // Model first: on 2.1 a new shape could hide the model choice, as it does in the composer.
      await pickAgentImageModel(page, sub);
      await pickAspect(page, imageAspect, sub);
      const x1 = sub.getByRole("radio", { name: "x1", exact: true }).first();
      if (!(await x1.isChecked().catch(() => false))) await x1.click({ timeout: 4000 }).catch(() => sub.getByText("x1", { exact: true }).first().click({ timeout: 4000 }));
    }
    await pause(page, 300);
    // The old panel had a Save button; the new one saves as you go.
    const save = page.getByRole("button", { name: "Save", exact: true });
    if (await save.isVisible().catch(() => false)) await save.click();
    await pause(page, 1200);
  } finally {
    // Saved or not, never leave the panel covering the composer: the next step needs the Agent button.
    await closeAgentSettings(page);
  }
}

// "Reuse prompt" on an agent-made tile opens the agent's session panel, which hides the normal composer.
export async function closeAgentSession(page: Page): Promise<void> {
  const panel = page.getByRole("button", { name: "Start new session" });
  if (await panel.isVisible().catch(() => false)) {
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await pause(page, 1000);
  }
  await closeAgentPanel(page);
  const clear = page.getByRole("button", { name: "Clear prompt" });
  if (await clear.isVisible().catch(() => false)) await clear.click();
  else await clearPrompt(page);
  await pause(page, 400);
}

// Bulk downloads go at an even, human pace: as quick as the steps allow (about 2.5 s), then held to a random 4-4.4 s each.
export const downloadPace = () => 4000 + Math.random() * 400;

// Progress the panel and flow_wait show; with FLOW_MCP_DEBUG set, also a timed line on stderr to find slow steps.
const t0s = new WeakMap<Job, number>();
export function step(job: Job, text: string | undefined): void {
  job.progress = text;
  if (!process.env.FLOW_MCP_DEBUG || !text) return;
  if (!t0s.has(job)) t0s.set(job, Date.now());
  console.error(`[flow-mcp ${job.id}] ${((Date.now() - t0s.get(job)!) / 1000).toFixed(1)}s ${text}`);
}

// One collection per batch, named after its folder and job, so a rerun never mixes with an older set.
export const collectionFor = (job: Job) => `${basename(job.params.output_dir)}-${job.id}`;

// Continues a clip from its own last frame WITH characters still attached - the combination the composer refuses.
export async function runContinue(job: Job): Promise<string[]> {
  const page = await requireFlowProject();
  const s = job.params;
  const balance = await readCredits(page).catch(() => undefined);
  if (balance === 0 || (await hasInsufficientCreditsUi(page))) {
    throw new CreditExhaustedError({
      creditsRemaining: balance,
      reason: "Insufficient credits to continue video clip.",
    });
  }

  await ensureProjectGrid(page);
  const wanted = s.continue_from!.toLowerCase();
  const matches = (a: FlowAsset) => a.kind === "video" && a.name.toLowerCase().startsWith(wanted);
  const source = (await scanGrid(page, (assets) => assets.some(matches))).find(matches);
  if (!source) throw new Error(`No video whose title starts with "${s.continue_from}". Use flow_assets to list titles.`);

  try {
    // 1. Open the clip and park the playhead on its final frame, then let Flow save that frame as an image.
    job.progress = "saving the last frame";
    const tile = tileOf(page, source);
    await hoverTile(page, tile);
    await tile.click();
    await page.waitForURL(/\/edit\//, { timeout: 30_000 });
    await pause(page, 4000);
    await page.getByRole("button", { name: "Skip to next clip" }).click();
    await pause(page, 2500);
    await page.getByRole("button", { name: "Save frame" }).click();
    await pause(page, 4500);
    await page.getByRole("button", { name: "Back button to go to previous page" }).click();
    await pause(page, 3500);
    await ensureProjectGrid(page);
    await scrollToTop(page);

    // 2. Animate the frame we just saved. Flow names it after the source and puts the newest copy at the top, and
    //    the click also flips Agent on, which is what lets a character ride along.
    job.progress = "loading the frame into the composer";
    const frame = page.locator(`flow-grid-tile-container[aria-label="${`Saved frame from ${source.name}`.replace(/"/g, '\\"')}"]`).first();
    await frame.waitFor({ state: "visible", timeout: 30_000 });
    await hoverTile(page, frame);
    await frame.getByRole("button", { name: "More options" }).click();
    await pause(page, 1500);
    await page.getByRole("menuitem", { name: "Animate", exact: true }).click();
    await pause(page, 3500);
    await setAgentMode(page, true);

    // 3. The second chip: an avatar ("Me") or any character. Only useful in likeness mode - Flow's first-frame tool
    //    (I2V) ignores extra references, and attaching one just makes the agent stop and ask which we meant.
    for (const name of s.continue_mode === "likeness" ? (s.attach ?? []) : []) {
      await attachAsset(page, page.getByRole("button", { name: "Add ingredients to the prompt box" }), name);
      await pause(page, 1200);
    }

    // 4. Agent mode asks for confirmation unless told not to, which would stall an unattended run.
    await setAgentSettings(page, "Never", s.aspect_ratio ?? "16:9");
    const cast = (s.attach ?? []).join(" and ");
    const exact = s.continue_mode !== "likeness";
    await typePrompt(
      page,
      (exact
        ? `Use I2V, Flow's first frame animation tool. The attached frame is the FIRST FRAME of this clip: begin exactly ` +
          `on it, with the same framing, lighting, colours, wardrobe and set, and continue from there with no cut, as an ` +
          `unbroken continuation of the shot it came from. Do not use any other reference.`
        : `Use R2V, reference-to-video, with the attached frame and ${cast || "the attached reference"} both as references, ` +
          `so the look and the person stay consistent through the clip. Open as close to the attached frame as you can.`) +
        ` ${s.prompt}`,
    );
    const before = await mediaIds(page);
    job.progress = "generating";
    const start = page.getByRole("button", { name: "Start generation" });
    if (!(await start.isEnabled())) {
      if (await hasInsufficientCreditsUi(page)) {
        const creditsRemaining = await readCredits(page).catch(() => undefined);
        throw new CreditExhaustedError({
          creditsRemaining,
          reason: "Flow disabled Start generation on continue due to insufficient credits.",
        });
      }
      throw new Error("Flow did not accept the continue prompt (Start generation stayed disabled).");
    }
    await start.click();

    // The agent sometimes still stops to ask which tool to use. Nobody is watching an unattended run, so answer it.
    for (let i = 0; i < 12; i++) {
      await pause(page, 5000);
      const asking = await page.evaluate(() => /Would you like to|which you prefer|I2V|R2V/i.test(document.body.innerText));
      const working = await page.evaluate(() => /\d{1,3}%/.test(document.body.innerText));
      if (working) break;
      if (!asking) continue;
      job.progress = "answering the agent's question";
      await typePrompt(
        page,
        exact
          ? "Use I2V, first frame animation. Start exactly on that frame and continue from it with no cut. Do not use the other reference."
          : "Use R2V, reference-to-video, using both attached references so the person stays consistent.",
      );
      await page.keyboard.press("Enter");
      await pause(page, 6000);
      break;
    }

    const fresh = await waitForNewMedia(page, before, 1, VIDEO_TIMEOUT_MS, job, "video");
    job.progress = undefined;
    mkdirSync(s.output_dir, { recursive: true });
    const saved = await downloadMedia(page, fresh[0], join(s.output_dir, s.file_stem), s.download_quality);
    const after = await readCredits(page).catch(() => undefined);
    if (balance !== undefined && after !== undefined) job.credits = balance - after;
    return saved;
  } finally {
    // Leave the composer the way the rest of the driver expects to find it. Order matters: the session panel has to go
    // first and the grid has to be back, otherwise the toggles below are clicking at something that is not there.
    await closeAgentSession(page).catch(() => {});
    await pause(page, 1500);
    await ensureProjectGrid(page).catch(() => {});
    await setAgentSettings(page, "Always").catch(() => {});
    await setAgentMode(page, false).catch(() => {});
    const clear = page.getByRole("button", { name: "Clear prompt" });
    if (await clear.isVisible().catch(() => false)) await clear.click().catch(() => {});
  }
}

// A fresh Flow project, so a film can start from scratch without anyone clicking. Mapped live (2026-10-30): Flow's home
// page has one button "New project", which opens /project/<uuid>; on the project page the name is a text box whose
// accessible name is "Editable text" (it holds Flow's default name, e.g. "Oct 29 - 22:17").
export async function createProject(title?: string): Promise<{ id: string; url: string; title: string }> {
  const cfg = getConfig();
  const page = await getFlowPage();
  await page.goto(inEnglish(cfg.flowUrl), { waitUntil: "domcontentloaded" });
  if (isSignInUrl(page.url(), cfg)) {
    throw new AppError(503, ERROR_CODES.AUTH_REQUIRED, t("error.AUTH_REQUIRED"));
  }
  const button = page.getByRole("button", { name: /new project/i }).first();
  // Since 2026-12-15 the home page has tabs "Quick Flows" | "Projects", and "New project" sits on the Projects tab
  // (mapped 2026-12-16). Flow reopens the tab last used, so pick Projects when Quick Flows is showing.
  const projects = page.getByRole("tablist", { name: "Homepage sections" }).getByRole("tab", { name: "Projects", exact: true });
  await button.or(projects).first().waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined);
  if ((await projects.isVisible().catch(() => false)) && (await projects.getAttribute("aria-selected").catch(() => null)) !== "true") {
    await projects.click({ timeout: 5000 });
    await page.waitForTimeout(1000);
  }
  await button.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {
    throw new AppError(503, ERROR_CODES.AUTH_REQUIRED, "Flow's home page shows no \"New project\" button. Check the Flow window is signed in.");
  });
  await button.click();
  await page.waitForURL(/\/project\/[0-9a-f-]{36}/, { timeout: 30_000 }).catch(() => {
    throw new Error("Pressed \"New project\" but Flow did not open a project within 30 s.");
  });
  const id = page.url().match(/\/project\/([0-9a-f-]{36})/)![1];
  const name = page.getByRole("textbox", { name: "Editable text" }).first();
  await name.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
  if (title?.trim()) {
    await name.fill(title.trim()).catch(() => undefined);
    await name.press("Enter").catch(() => undefined);
    await page.waitForTimeout(1200);
  }
  const shown = (await name.inputValue().catch(() => "")) || title || "";
  return { id, url: `${new URL(page.url()).origin}/project/${id}`, title: shown };
}
