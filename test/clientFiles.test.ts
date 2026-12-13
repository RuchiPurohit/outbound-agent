// Tests for client files, which are the prompts and documents that are written to disk for a workflow run and referenced in the workflow's prompt.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openDatabase } from "../src/db/database.js";
import { OutboundStore } from "../src/db/store.js";
import { defaultSetup } from "../src/prompts/clientSetup.js";
import { launchWorkflow, type WorkflowRequest } from "../src/workflows/runner.js";

async function settle(store: OutboundStore): Promise<void> {
  for (let i = 0; i < 100 && store.listWorkflowRuns().some(({ status }) => status === "RUNNING" || status === "PENDING"); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A campaign with an approved, researched prospect whose first email was sent. */
function fixture(client: "convokit" | "acme" | "none") {
  const db = openDatabase(":memory:");
  const store = new OutboundStore(db);
  const setup = defaultSetup("convokit");
  if (client === "acme") setup.profile = { ...setup.profile, productName: "AcmeChat", productSummary: "ACME_SUMMARY" };
  const owner = client === "none" ? undefined : store.createClient({ name: client === "acme" ? "Acme" : "ConvoKit", setup });
  const campaign = store.createCampaign({ name: "Test", segment: "SaaS", clientId: owner?.id });
  const company = store.createCompany({ campaignId: campaign.id, name: "Example", domain: "example.com" });
  store.reviewCompany(company.id, "APPROVED");
  const contact = store.createContact({ companyId: company.id, name: "Pat" });
  store.reviewContact(contact.id, "APPROVED");
  store.recordEmailDiscovery({ contactId: contact.id, emailStatus: "PUBLICLY_LISTED", email: "pat@example.com", sourceUrl: "https://example.com/team" });
  const research = store.saveProspectResearch({
    contactId: contact.id,
    signals: [{ signal: "Launched shared workspaces", sourceUrl: "https://example.com/launch" }],
    strongestSignalIndex: 0, painHypothesis: "May need conversations", relevance: "Chat"
  });
  const runsRoot = mkdtempSync(join(tmpdir(), "client-runs-"));
  const prompts: string[] = [];
  const launch = async (request: WorkflowRequest) => {
    launchWorkflow(db, request, {
      runsRoot, resolveExecutable: () => "simulated-codex", spawnProcess: (_e, args) => {
        prompts.push(args[args.length - 1]!);
        return spawn(process.execPath, ["-e", "0"]);
      }
    });
    await settle(store);
    return prompts.at(-1)!;
  };
  const close = () => { db.close(); rmSync(runsRoot, { recursive: true, force: true }); };
  return { db, store, campaign, contact, research, runsRoot, launch, close };
}

describe("Client files for workflow runs", () => {
  it("writes the client's stage prompt and documents and points company discovery at them", async () => {
    const f = fixture("convokit");
    try {
      const prompt = await f.launch({ campaignId: f.campaign.id, kind: "COMPANY_DISCOVERY", targetCount: 3 });
      const [dir] = readdirSync(f.runsRoot);
      assert.match(dir!, /^campaign-\d+-company-discovery-/);
      const path = (file: string) => join(f.runsRoot, dir!, file);
      assert.deepEqual(readdirSync(join(f.runsRoot, dir!)).sort(), ["COMPANY_PROFILE.md", "ICP.md", "PRODUCT.md", "company-discovery.md"]);
      assert.match(prompt, new RegExp(`Read AGENTS\\.md, then this run's client files for ConvoKit: ${path("company-discovery.md")}, ${path("COMPANY_PROFILE.md")}, ${path("ICP.md")}, ${path("PRODUCT.md")}\\.`));
      assert.match(prompt, /replace prompts\/company-discovery\.md, docs\/ICP\.md, docs\/PRODUCT\.md/);
      assert.doesNotMatch(prompt, /Read AGENTS\.md, docs\/ICP\.md/);
      const stage = readFileSync(path("company-discovery.md"), "utf8");
      assert.match(stage, new RegExp(`Read AGENTS\\.md, ${path("COMPANY_PROFILE.md")}, ${path("ICP.md")}, ${path("PRODUCT.md")} before starting`));
      assert.match(readFileSync(path("ICP.md"), "utf8"), /^# Conversion-oriented ICP/);
      const run = f.store.listWorkflowRuns()[0]!;
      assert.equal(JSON.parse(run.details!).clientFiles.stagePrompt, path("company-discovery.md"));
    } finally { f.close(); }
  });

  it("uses the client's product name instead of ConvoKit", async () => {
    const f = fixture("acme");
    try {
      const contacts = await f.launch({ campaignId: f.campaign.id, kind: "CONTACT_DISCOVERY" });
      assert.match(contacts, /client files for Acme: .*contact-discovery\.md, .*ICP\.md\./);
      assert.match(contacts, /\(AcmeChat\) as the product being sold/);
      const generation = await f.launch({ campaignId: f.campaign.id, kind: "EMAIL_GENERATION", contactIds: [f.contact.id] });
      assert.match(generation, /treat the client's product \(AcmeChat\) as the product being sold instead of ConvoKit/);
      assert.match(generation, /AcmeChat capabilities against the client's PRODUCT\.md/);
      assert.doesNotMatch(generation, /chat engagement hypotheses/);
      assert.doesNotMatch(generation, /docs\/PRODUCT\.md or its current official/);
      const dir = readdirSync(f.runsRoot).find((name) => name.includes("email-generation"))!;
      assert.deepEqual(readdirSync(join(f.runsRoot, dir)).sort(), ["COMPANY_PROFILE.md", "EMAIL_RULES.md", "PRODUCT.md", "email-generation.md"]);
      assert.match(readFileSync(join(f.runsRoot, dir, "PRODUCT.md"), "utf8"), /^# AcmeChat product profile[\s\S]*ACME_SUMMARY/);
    } finally { f.close(); }
  });

  it("keeps the shared email-discovery procedure alongside the client's files", async () => {
    const f = fixture("convokit");
    try {
      f.db.prepare("UPDATE contacts SET email = NULL, email_status = 'UNKNOWN'").run();
      const prompt = await f.launch({ campaignId: f.campaign.id, kind: "EMAIL_DISCOVERY" });
      assert.match(prompt, /Also read prompts\/email-discovery\.md for the email-discovery procedure/);
      assert.match(prompt, /The client files replace docs\/ICP\.md, which describe/);
      assert.doesNotMatch(prompt, /replace prompts\/email-discovery\.md/);
    } finally { f.close(); }
  });

  it("drafts follow-up rewrites from the client's follow-up prompt", async () => {
    const f = fixture("convokit");
    try {
      const first = f.store.createOutreach({ contactId: f.contact.id, subject: "Hi", body: "FIRST", researchId: f.research.strongestResearchId! });
      f.store.approveOutreachForSending(first.id);
      f.db.prepare("UPDATE outreach SET status = 'SENT', sent_at = ? WHERE id = ?").run(new Date().toISOString(), first.id);
      const followUp = f.store.createFollowUp({ outreachId: first.id, body: "FOLLOW" });
      const prompt = await f.launch({ campaignId: f.campaign.id, kind: "DRAFT_REWRITE", outreachId: followUp.id, feedback: "Shorter" });
      assert.match(prompt, /follow-up-generation\.md, .*PRODUCT\.md, .*EMAIL_RULES\.md\./);
      assert.match(prompt, /replace prompts\/follow-up-generation\.md/);
      assert.doesNotMatch(prompt, /also read prompts\/follow-up-generation\.md/);
    } finally { f.close(); }
  });

  it("keeps the repository files for a campaign without a client", async () => {
    const f = fixture("none");
    try {
      const prompt = await f.launch({ campaignId: f.campaign.id, kind: "COMPANY_DISCOVERY", targetCount: 3 });
      assert.match(prompt, /^Read AGENTS\.md, docs\/ICP\.md, docs\/PRODUCT\.md, and prompts\/company-discovery\.md\./);
      assert.equal(existsSync(f.runsRoot) && readdirSync(f.runsRoot).length, 0);
    } finally { f.close(); }
  });
});
