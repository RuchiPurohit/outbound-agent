//Tests for client context center, which is the workflow that reads a client's website and extra pages, fills in the client setup and context fields, and pauses email drafting until the user confirms the AI-filled capabilities.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openDatabase } from "../src/db/database.js";
import { OutboundStore } from "../src/db/store.js";
import { buildDocument, defaultSetup, PROFILE_RESEARCH_FIELDS } from "../src/prompts/clientSetup.js";
import { renderClientsPage } from "../src/web/clientsPage.js";
import { checkContextUrls, launchClientContext } from "../src/workflows/clientContext.js";
import { validateRequest } from "../src/workflows/runner.js";

function fixture() {
  const db = openDatabase(":memory:");
  const store = new OutboundStore(db);
  const client = store.createClient({ name: "Acme" });
  return { db, store, client };
}

type Entry = { section: string; key: string; value: unknown; sources?: string[] };
/** Saves entries, reporting every company-profile point they don't fill as not found. */
function save(store: OutboundStore, clientId: number, entries: Entry[], runId: number | null = null) {
  const filled = new Set(entries.map(({ section, key }) => `${section}.${key}`));
  const notFound = PROFILE_RESEARCH_FIELDS.filter((id) => !filled.has(id))
    .map((id) => ({ section: "profile", key: id.slice("profile.".length), reason: `No ${id} on the site` }));
  return store.applyClientContext(clientId, entries, runId, notFound);
}

const SUMMARY = { section: "profile", key: "productSummary", value: "Scheduling API for clinics.", sources: ["https://acme.test/"] };
const CAPABILITIES = { section: "profile", key: "capabilities", value: ["booking API", " reminders "], sources: ["https://acme.test/features"] };
const SEGMENTS = { section: "company-discovery", key: "prioritySegments", value: ["dental clinics", "physio chains"], sources: ["https://acme.test/customers"] };

describe("AI context center", () => {
  it("fills blank inputs as AI-filled, adds standard defaults, and validates what it saves", () => {
    const f = fixture();
    try {
      const result = save(f.store, f.client.id, [SUMMARY, CAPABILITIES, SEGMENTS], null);
      assert.deepEqual(result.suggested, []);
      assert.ok(result.filled.includes("profile.capabilities"));
      assert.ok(result.filled.includes("email-discovery.addressSources"), "standard input filled");
      const client = f.store.getClient(f.client.id)!;
      assert.deepEqual(client.setup.profile.capabilities, ["booking API", "reminders"]);
      assert.deepEqual(client.context.fields["profile.capabilities"]?.sources, ["https://acme.test/features"]);
      assert.equal(client.context.fields["profile.capabilities"]?.state, "AI");
      assert.equal(client.context.fields["email-discovery.addressSources"]?.state, "AI");
      assert.deepEqual(client.setup["email-discovery"].addressSources, defaultSetup("convokit")["email-discovery"].addressSources);

      const apply = (entry: object) => () => save(f.store, f.client.id, [entry as Entry]);
      assert.throws(apply({ ...CAPABILITIES, sources: [] }), /factual and needs at least one source/);
      assert.throws(apply({ section: "profile", key: "senderName", value: "Bot" }), /set only by the user/);
      assert.throws(apply({ section: "profile", key: "nope", value: "x" }), /Unknown input/);
      assert.throws(apply({ section: "email-generation", key: "targetWords", value: "100" }), /whole number/);
      assert.throws(apply({ ...SEGMENTS, sources: ["ftp://x"] }), /http\(s\) URLs/);
      assert.throws(() => save(f.store, f.client.id, [SUMMARY, SUMMARY]), /more than once/);
    } finally { f.db.close(); }
  });

  it("never overwrites the user's inputs: different findings become suggestions", () => {
    const f = fixture();
    try {
      f.store.updateClientSection(f.client.id, "profile", { ...f.client.setup.profile, productSummary: "MY SUMMARY", senderName: "Sam" });
      save(f.store, f.client.id, [SUMMARY, CAPABILITIES]);
      let client = f.store.getClient(f.client.id)!;
      assert.equal(client.setup.profile.productSummary, "MY SUMMARY");
      assert.equal(client.context.fields["profile.productSummary"]?.state, "SUGGESTED");
      assert.equal(client.context.fields["profile.productSummary"]?.value, "Scheduling API for clinics.");

      // A second run replaces AI-filled values freely, and leaves an identical finding alone.
      const again = save(f.store, f.client.id, [{ ...CAPABILITIES, value: ["booking API", "waitlists"] }, { ...SUMMARY, value: "MY SUMMARY" }]);
      assert.deepEqual(again.filled.filter((id) => id.startsWith("profile.") && id !== "profile.researchLimitations"), ["profile.capabilities"]);
      assert.deepEqual(again.unchanged, ["profile.productSummary"]);

      f.store.resolveClientSuggestion(f.client.id, "profile.productSummary", "use");
      client = f.store.getClient(f.client.id)!;
      assert.equal(client.setup.profile.productSummary, "Scheduling API for clinics.");
      assert.equal(client.context.fields["profile.productSummary"], undefined);
      assert.throws(() => f.store.resolveClientSuggestion(f.client.id, "profile.productSummary", "dismiss"), /No pending suggestion/);
    } finally { f.db.close(); }
  });

  it("makes an input the user's once they edit or confirm it", () => {
    const f = fixture();
    try {
      save(f.store, f.client.id, [SUMMARY, CAPABILITIES, SEGMENTS]);
      let client = f.store.getClient(f.client.id)!;
      f.store.updateClientSection(f.client.id, "profile", { ...client.setup.profile, productSummary: "Edited" });
      client = f.store.getClient(f.client.id)!;
      assert.equal(client.context.fields["profile.productSummary"], undefined, "edited input is the user's");
      assert.equal(client.context.fields["profile.capabilities"]?.state, "AI", "unchanged input stays AI-filled");
      assert.equal(f.store.confirmClientFields(f.client.id, { ids: ["profile.capabilities"] }), 1);
      assert.equal(f.store.confirmClientFields(f.client.id, { section: "company-discovery" }), 1);
      client = f.store.getClient(f.client.id)!;
      assert.equal(client.context.fields["profile.capabilities"], undefined);
      assert.equal(client.context.fields["company-discovery.prioritySegments"], undefined);
      assert.equal(client.context.fields["email-discovery.addressSources"]?.state, "AI");
    } finally { f.db.close(); }
  });

  it("pauses email drafting until AI-filled capabilities are confirmed", () => {
    const f = fixture();
    try {
      const campaign = f.store.createCampaign({ name: "C", segment: "S", clientId: f.client.id });
      save(f.store, f.client.id, [CAPABILITIES]);
      const request = { campaignId: campaign.id, kind: "EMAIL_GENERATION" as const, contactIds: [1] };
      assert.throws(() => validateRequest(f.store, request), /filled from its website by AI\. Review and confirm them/);
      assert.throws(() => validateRequest(f.store, { campaignId: campaign.id, kind: "FOLLOW_UP_GENERATION", outreachIds: [1] }), /confirm them/);
      f.store.confirmClientFields(f.client.id, { ids: ["profile.capabilities"] });
      assert.throws(() => validateRequest(f.store, request), /Every selected prospect/);
      assert.equal(f.store.draftingBlockedReason(campaign.id), undefined);
    } finally { f.db.close(); }
  });

  it("runs Codex for the client with a brief listing every input and how to save", async () => {
    const f = fixture();
    const runsRoot = mkdtempSync(join(tmpdir(), "context-runs-"));
    try {
      f.store.updateClientSection(f.client.id, "profile", { ...f.client.setup.profile, productSummary: "MINE" });
      const prompts: string[] = [];
      const run = launchClientContext(f.db, { clientId: f.client.id, website: "https://acme.test", extraUrls: ["", "https://acme.test/pricing"] }, {
        runsRoot, resolveExecutable: () => "simulated-codex",
        spawnProcess: (_e, args) => { prompts.push(args.at(-1)!); return spawn(process.execPath, ["-e", "0"]); },
      });
      assert.equal(run.kind, "CLIENT_CONTEXT");
      assert.equal(run.clientId, f.client.id);
      assert.equal(run.campaignId, null);
      assert.deepEqual(f.store.listClientWorkflowRuns(f.client.id).map(({ id }) => id), [run.id]);
      const brief = JSON.parse(run.details!).brief as string;
      assert.match(prompts[0]!, new RegExp(`then ${brief.replaceAll(".", "\\.")} and follow it`));
      const text = readFileSync(brief, "utf8");
      assert.match(text, /- Website: https:\/\/acme\.test\n- Also read: https:\/\/acme\.test\/pricing/);
      assert.match(text, new RegExp(`store\\.applyClientContext\\(${f.client.id}, \\[[\\s\\S]*\\], ${run.id}, \\[`));
      assert.match(text, /## Company profile checklist \(every point is required\)/);
      assert.match(text, /\d+\. `productSummary`: \*\*Company overview\*\* \(string \(may contain newlines\); set by the user \(your value becomes a suggestion\); needs sources\)\. Homepage/);
      assert.match(text, /\d+\. `pricing`: \*\*Pricing model summary\*\* .*blank; needs sources\)\. The pricing page/);
      assert.match(text, /\| `company-discovery` \| `prioritySegments` \|/);
      assert.match(text, /\], \d+, \[\n  \{ section: "profile", key: "socialProof", reason:/);
      assert.doesNotMatch(text, /`senderName`/);
      assert.throws(() => launchClientContext(f.db, { clientId: f.client.id, website: "https://acme.test" }, { runsRoot }), /already active/);
      for (let i = 0; i < 100 && f.store.getWorkflowRun(run.id)!.status === "RUNNING"; i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.equal(f.store.getWorkflowRun(run.id)!.status, "COMPLETED");
    } finally { f.db.close(); rmSync(runsRoot, { recursive: true, force: true }); }
  });

  it("refuses a save that leaves a company-profile point neither filled nor reported", () => {
    const f = fixture();
    try {
      assert.throws(() => f.store.applyClientContext(f.client.id, [SUMMARY]), /Cover every company-profile point[\s\S]*profile\.pricing/);
      const notFound = PROFILE_RESEARCH_FIELDS.filter((id) => id !== "profile.productSummary")
        .map((id) => ({ section: "profile", key: id.slice(8), reason: "" }));
      assert.throws(() => f.store.applyClientContext(f.client.id, [SUMMARY], null, notFound), /give a reason/);
      assert.throws(() => f.store.applyClientContext(f.client.id, [SUMMARY], null,
        [...notFound.map((item) => ({ ...item, reason: "x" })), { section: "profile", key: "productSummary", reason: "x" }]), /both filled and reported/);

      const result = save(f.store, f.client.id, [SUMMARY, CAPABILITIES]);
      assert.ok(result.notFound.includes("profile.pricing"));
      const client = f.store.getClient(f.client.id)!;
      assert.equal(client.context.fields["profile.pricing"]?.state, "NOT_FOUND");
      assert.equal(client.context.fields["profile.pricing"]?.reason, "No profile.pricing on the site");
      assert.match(String(client.setup.profile.researchLimitations), /^Not found: .*Pricing model summary: No profile\.pricing on the site/);
      const html = renderClientsPage(f.store, new URL(`http://localhost/?client=${f.client.id}`));
      assert.match(html, /Not found by AI<\/span><span>No profile\.pricing on the site/);
    } finally { f.db.close(); }
  });

  it("builds COMPANY_PROFILE.md in the company profile format", () => {
    const doc = buildDocument("profile", defaultSetup("convokit"));
    for (const heading of ["## Company domain\n\nconvokit.app", "## Company name\n\nConvoKit", "### Company overview", "### Top highlighted products or services\n\n1. Conversation API |",
      "### Pricing model summary\n\nStarter: $99/month", "### Target roles (buyer vs user)", "### Anti-personas / bad fit", "### Pain points", "### Value proposition",
      "### Advantage over competitors", "### Primary competitors", "## Social proof\n\nNo customer names", "### CTA\n\nStart 7-day trial",
      "Research limitations: Some first-party subpages", "- https://convokit.app/pricing", "Emails may claim only these\nconfirmed capabilities"]) {
      assert.ok(doc.includes(heading), heading);
    }
    assert.doesNotMatch(doc, /NOT SET/);
  });

  it("checks the website and extra pages", () => {
    assert.throws(() => checkContextUrls("acme", []), /Not a valid website URL/);
    assert.throws(() => checkContextUrls("https://acme.test", Array(11).fill("https://acme.test/x")), /at most 10/);
    assert.deepEqual(checkContextUrls(" https://acme.test ", [" ", "https://acme.test/a"]), { website: "https://acme.test", extra: ["https://acme.test/a"] });
  });

  it("shows AI-filled marks, suggestions, and the pause on drafting on the Clients page", () => {
    const f = fixture();
    try {
      f.store.updateClientSection(f.client.id, "company-discovery", { ...f.client.setup["company-discovery"], prioritySegments: ["mine"] });
      save(f.store, f.client.id, [SUMMARY, CAPABILITIES, SEGMENTS]);
      const html = renderClientsPage(f.store, new URL(`http://localhost/?client=${f.client.id}`));
      assert.match(html, /AI context center/);
      assert.match(html, /Email drafting is paused for this client/);
      assert.match(html, /AI-filled<\/span><span> from <a href="https:\/\/acme\.test\/features"/);
      assert.match(html, /formaction="\/clients\/\d+\/context\/confirm" formnovalidate name="field" value="profile\.capabilities"/);
      assert.match(html, /AI suggestion[\s\S]*name="use" value="company-discovery\.prioritySegments"[\s\S]*dental clinics/);
      assert.match(html, /name="section" value="profile">Confirm all \d+ AI-filled/);
      assert.match(html, /\d+ to confirm<\/span>/);
    } finally { f.db.close(); }
  });
});
