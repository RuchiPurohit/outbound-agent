import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDatabase } from "../src/db/database.js";
import { OutboundStore } from "../src/db/store.js";
import { GmailClient, type GmailTokens, type TokenStore } from "../src/gmail/client.js";
import { EmailSending, TEST_FOLLOW_UP_BODY } from "../src/gmail/sending.js";
import { listFollowUpDrafts, renderFollowUps } from "../src/web/followUps.js";
import { renderProspectStages } from "../src/web/prospectStages.js";
import { buildPrompt, validateRequest } from "../src/workflows/runner.js";

const sender = "sender@example.com";
const config = { clientId: "test-client", clientSecret: "test-secret", redirectUri: "http://127.0.0.1:3000/gmail/callback", expectedSender: sender };
class MemoryTokens implements TokenStore {
  constructor(public value?: GmailTokens) {}
  load() { return this.value; }
  save(value: GmailTokens) { this.value = value; }
  clear() { this.value = undefined; }
}

async function sentFixture() {
  const db = openDatabase(":memory:");
  const store = new OutboundStore(db);
  const campaign = store.createCampaign({ name: "Test", segment: "SaaS" });
  const company = store.createCompany({ campaignId: campaign.id, name: "Example", domain: "example.com" });
  store.reviewCompany(company.id, "APPROVED");
  const contact = store.createContact({ companyId: company.id, name: "Pat" });
  store.reviewContact(contact.id, "APPROVED");
  store.recordEmailDiscovery({ contactId: contact.id, emailStatus: "PUBLICLY_LISTED", email: "pat@example.com", sourceUrl: "https://example.com/team" });
  const research = store.saveProspectResearch({ contactId: contact.id,
    signals: [{ signal: "Launched shared workspaces", sourceUrl: "https://example.com/launch" }],
    strongestSignalIndex: 0, painHypothesis: "May need conversations", relevance: "ConvoKit chat infrastructure" });
  const first = store.createOutreach({ contactId: contact.id, subject: "Shared workspaces", body: "FIRST_BODY",
    researchId: research.strongestResearchId! });
  store.approveOutreachForSending(first.id);
  const requests: RequestInit[] = [];
  const gmail = new GmailClient(config, new MemoryTokens({ clientId: config.clientId, email: sender,
    accessToken: "token", refreshToken: "refresh", expiresAt: Date.now() + 3_600_000 }), async (_url, init) => {
    requests.push(init!); return Response.json({ id: `message-${requests.length}`, threadId: "thread-1" });
  });
  const sending = new EmailSending(store, gmail);
  const firstDelivery = await sending.sendApproved(first.id, { fromEmail: sender, toEmail: "pat@example.com", subject: first.subject, body: first.body });
  const backdate = (days: number) => db.prepare("UPDATE outreach SET sent_at = ? WHERE id = ?")
    .run(new Date(Date.now() - days * 86_400_000).toISOString(), first.id);
  return { db, store, campaign, contact, first, firstDelivery, sending, requests, backdate };
}

// Covers follow-up lists and generation selection, approval and send timing, threaded
// delivery, recipient/transport checks, and cancellation after replies or bounces,
// including do-not-contact enforcement and test follow-ups.
describe("Follow-ups", () => {
  it("moves sent emails to the follow-ups tab and keeps follow-ups out of first-touch lists", async () => {
    const f = await sentFixture();
    try {
      assert.doesNotMatch(renderProspectStages(f.store, f.campaign.id), /FIRST_BODY/);
      const empty = renderFollowUps(f.store, f.campaign.id);
      assert.match(empty, new RegExp(`id="sent-${f.first.id}"`));
      assert.match(empty, /in 7 days/);
      assert.match(empty, new RegExp(`name="outreachIds" value="${f.first.id}"`));
      const followUp = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_BODY" });
      assert.equal(followUp.subject, "Re: Shared workspaces");
      assert.equal(followUp.researchId, f.first.researchId);
      assert.equal(followUp.status, "DRAFT");
      assert.deepEqual(f.store.listOutreach(f.contact.id).map(({ id }) => id), [f.first.id]);
      assert.throws(() => f.store.createFollowUp({ outreachId: f.first.id, body: "again" }), /not an email waiting for a draft/);
      const html = renderFollowUps(f.store, f.campaign.id, f.first.id);
      assert.match(html, /FOLLOW_UP_BODY/);
      assert.match(html, /name="subject"[^>]*readonly/);
      assert.doesNotMatch(html, new RegExp(`name="outreachIds" value="${f.first.id}"`));
      f.store.editOutreach(followUp.id, { subject: "Changed", body: "Edited body" });
      assert.equal(f.store.getOutreach(followUp.id)?.subject, "Re: Shared workspaces");
    } finally { f.db.close(); }
  });

  it("allows approval early but blocks sending until day 7, then threads the reply", async () => {
    const f = await sentFixture();
    try {
      const followUp = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_BODY" });
      f.store.approveOutreachForSending(followUp.id);
      const expected = { fromEmail: sender, toEmail: "pat@example.com", subject: followUp.subject, body: followUp.body };
      await assert.rejects(f.sending.sendApproved(followUp.id, expected), /not due until/);
      assert.match(renderFollowUps(f.store, f.campaign.id), /Sending unlocks [A-Z][a-z]{2} [0-9]{1,2}, [0-9]{4}/);
      f.backdate(7);
      await f.sending.sendApproved(followUp.id, expected);
      const payload = JSON.parse(String(f.requests[1]!.body)) as { raw: string; threadId?: string };
      assert.equal(payload.threadId, "thread-1");
      const mime = Buffer.from(payload.raw, "base64url").toString("utf8");
      assert.match(mime, new RegExp(`In-Reply-To: <${f.firstDelivery.id}@outbound-agent.local>`));
      assert.match(mime, new RegExp(`References: <${f.firstDelivery.id}@outbound-agent.local>`));
      assert.equal(f.store.getOutreach(followUp.id)?.status, "SENT");
      assert.equal(f.store.getOutreach(followUp.id)?.followUpStep, 1);
      assert.match(renderFollowUps(f.store, f.campaign.id), /Step 3 · Follow-up 2: close the loop due/);
    } finally { f.db.close(); }
  });

  it("offers Send all approved follow-ups only for follow-ups that are due and sendable", async () => {
    const f = await sentFixture();
    try {
      const followUp = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_BODY" });
      const sendAll = /href="\/campaigns\/\d+\/follow-ups\/send-all">Send all approved follow-ups \(1\)/;
      assert.deepEqual(f.store.listSendableOutreach(f.campaign.id, "follow-ups"), []);
      f.store.approveOutreachForSending(followUp.id);
      assert.deepEqual(f.store.listSendableOutreach(f.campaign.id, "follow-ups"), []);
      const early = renderFollowUps(f.store, f.campaign.id);
      assert.doesNotMatch(early, sendAll);
      assert.match(early, /1 approved follow-up\(s\) are waiting for their send date/);
      f.backdate(7);
      assert.deepEqual(f.store.listSendableOutreach(f.campaign.id, "follow-ups").map(({ id }) => id), [followUp.id]);
      assert.deepEqual(f.store.listSendableOutreach(f.campaign.id, "first-touch"), []);
      assert.match(renderFollowUps(f.store, f.campaign.id), sendAll);
      assert.doesNotMatch(renderFollowUps(f.store, f.campaign.id, undefined, '<div class="notice" data-sending>'), sendAll);
      f.store.markOutreachReplied(f.first.id);
      assert.deepEqual(f.store.listSendableOutreach(f.campaign.id, "follow-ups"), []);
      assert.doesNotMatch(renderFollowUps(f.store, f.campaign.id), sendAll);
    } finally { f.db.close(); }
  });

  it("offers Approve all follow-up drafts only for drafts of unreplied sent emails", async () => {
    const f = await sentFixture();
    try {
      const approveAll = /action="\/campaigns\/\d+\/follow-ups\/approve-all"/;
      assert.doesNotMatch(renderFollowUps(f.store, f.campaign.id), approveAll);
      const followUp = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_BODY" });
      assert.deepEqual(listFollowUpDrafts(f.store, f.campaign.id).map(({ id }) => id), [followUp.id]);
      const html = renderFollowUps(f.store, f.campaign.id);
      assert.match(html, approveAll);
      assert.match(html, new RegExp(`name="ids" value="${followUp.id}"`));
      assert.match(html, /Approve all follow-up drafts → Ready to send \(1\)/);
      f.store.markOutreachReplied(f.first.id);
      assert.deepEqual(listFollowUpDrafts(f.store, f.campaign.id), []);
      assert.doesNotMatch(renderFollowUps(f.store, f.campaign.id), approveAll);
    } finally { f.db.close(); }
  });

  it("adds not-interested addresses to a do-not-contact list that blocks only that person", async () => {
    const f = await sentFixture();
    try {
      const company = f.store.getCompany(f.contact.companyId)!;
      const colleague = f.store.createContact({ companyId: company.id, name: "Sam" });
      f.store.reviewContact(colleague.id, "APPROVED");
      f.store.recordEmailDiscovery({ contactId: colleague.id, emailStatus: "PUBLICLY_LISTED", email: "sam@example.com", sourceUrl: "https://example.com/team" });
      const followUp = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_BODY" });
      f.store.approveOutreachForSending(followUp.id);
      f.backdate(8);

      assert.throws(() => f.store.addSuppressions(["not-an-email"]), /Not a valid email/);
      assert.throws(() => f.store.addSuppressions([" ", ""]), /at least one/);
      const result = f.store.addSuppressions(["PAT@example.com", "pat@example.com", "nobody@else.com"], "Not a priority");
      assert.deepEqual(result.added.map(({ email }) => email), ["pat@example.com", "nobody@else.com"]);
      assert.equal(result.repliedOutreach, 1);
      assert.deepEqual(f.store.addSuppressions(["pat@example.com"]).alreadyListed, ["pat@example.com"]);

      assert.equal(f.store.getOutreach(f.first.id)?.status, "REPLIED");
      assert.throws(() => f.store.assertReadyToSend(followUp.id), /replied/);
      assert.deepEqual(f.store.listSendableOutreach(f.campaign.id, "follow-ups"), []);
      assert.match(renderFollowUps(f.store, f.campaign.id), /Not interested · do not contact/);
      assert.deepEqual(f.store.listSuppressionMatches("pat@example.com").map(({ id }) => id), [f.contact.id]);
      const eligible = f.store.listEligibleProspects(f.campaign.id).map(({ id }) => id);
      assert.ok(!eligible.includes(f.contact.id));
      assert.ok(eligible.includes(colleague.id));
      assert.throws(() => f.store.createOutreach({ contactId: f.contact.id, subject: "Again", body: "x",
        researchId: f.first.researchId! }), /do-not-contact/);

      f.store.removeSuppression(result.added[0]!.id);
      assert.ok(f.store.listEligibleProspects(f.campaign.id).some(({ id }) => id === f.contact.id));
      assert.equal(f.store.getOutreach(f.first.id)?.status, "REPLIED");
      assert.throws(() => f.store.removeSuppression(result.added[0]!.id), /not on the do-not-contact list/);
    } finally { f.db.close(); }
  });

  it("cancels the follow-up once the prospect is marked as replied", async () => {
    const f = await sentFixture();
    try {
      const followUp = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_BODY" });
      f.store.approveOutreachForSending(followUp.id);
      f.backdate(8);
      assert.throws(() => f.store.markOutreachReplied(followUp.id), /first-touch/);
      f.store.markOutreachReplied(f.first.id);
      assert.throws(() => f.store.assertReadyToSend(followUp.id), /replied/);
      assert.match(renderFollowUps(f.store, f.campaign.id), /Replied/);
      assert.throws(() => f.store.createFollowUp({ outreachId: f.first.id, body: "x" }), /SENT emails without a reply/);
    } finally { f.db.close(); }
  });

  it("cancels follow-ups once the first email is marked as bounced", async () => {
    const f = await sentFixture();
    try {
      const followUp = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_BODY" });
      f.store.approveOutreachForSending(followUp.id);
      f.backdate(8);
      assert.throws(() => f.store.markOutreachBounced(f.first.id, " "), /bounce notice/);
      const bounced = f.store.markOutreachBounced(f.first.id, "mailer-daemon · 550 5.1.1 user unknown");
      assert.equal(bounced.status, "BOUNCED");
      assert.equal(bounced.bounceDetail, "mailer-daemon · 550 5.1.1 user unknown");
      assert.ok(bounced.bouncedAt);
      assert.throws(() => f.store.assertReadyToSend(followUp.id), /bounced/);
      assert.throws(() => f.store.markOutreachBounced(f.first.id, "again"), /Only SENT/);
      assert.throws(() => f.store.createFollowUp({ outreachId: f.first.id, body: "x" }), /SENT emails without a reply/);
      const html = renderFollowUps(f.store, f.campaign.id);
      assert.match(html, /Bounced/);
      assert.match(html, /550 5\.1\.1 user unknown/);
      assert.doesNotMatch(html, /Mark as replied/);
    } finally { f.db.close(); }
  });

  it("validates follow-up generation selections and scopes the prompt", async () => {
    const f = await sentFixture();
    try {
      const request = { campaignId: f.campaign.id, kind: "FOLLOW_UP_GENERATION" as const };
      assert.throws(() => validateRequest(f.store, request), /Select at least one sent email/);
      assert.throws(() => validateRequest(f.store, { ...request, outreachIds: [f.first.id, f.first.id] }), /unique/);
      assert.throws(() => validateRequest(f.store, { ...request, outreachIds: [999] }), /Every selected email/);
      validateRequest(f.store, { ...request, outreachIds: [f.first.id] });
      const prompt = buildPrompt({ ...request, outreachIds: [f.first.id] });
      assert.match(prompt, /prompts\/follow-up-generation\.md/);
      assert.match(prompt, new RegExp(`outreach IDs: \\[${f.first.id}\\]`));
      assert.match(prompt, /Do not approve, schedule, or send anything/);
      f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_BODY" });
      assert.throws(() => validateRequest(f.store, { ...request, outreachIds: [f.first.id] }), /has no draft yet/);
    } finally { f.db.close(); }
  });

  it("drafts Follow-up 2 only after Follow-up 1 was sent, and sends it a week later in the same thread", async () => {
    const f = await sentFixture();
    try {
      const first = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_1" });
      assert.equal(f.store.nextFollowUpStep(f.first.id), undefined);
      assert.throws(() => f.store.createFollowUp({ outreachId: f.first.id, body: "too early" }), /not an email waiting for a draft/);
      f.store.approveOutreachForSending(first.id);
      f.backdate(7);
      await f.sending.sendApproved(first.id, { fromEmail: sender, toEmail: "pat@example.com", subject: first.subject, body: first.body });

      assert.equal(f.store.nextFollowUpStep(f.first.id), 2);
      const request = { campaignId: f.campaign.id, kind: "FOLLOW_UP_GENERATION" as const, outreachIds: [f.first.id] };
      validateRequest(f.store, request);
      assert.match(buildPrompt(request), /nextFollowUpStep/);
      const second = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_2" });
      assert.equal(second.followUpStep, 2);
      assert.equal(second.subject, "Re: Shared workspaces");
      assert.equal(second.researchId, f.first.researchId);
      assert.equal(f.store.nextFollowUpStep(f.first.id), undefined);
      assert.throws(() => f.store.createFollowUp({ outreachId: f.first.id, body: "third" }), /not an email waiting for a draft/);

      f.store.approveOutreachForSending(second.id);
      const expected = { fromEmail: sender, toEmail: "pat@example.com", subject: second.subject, body: second.body };
      await assert.rejects(f.sending.sendApproved(second.id, expected), /not due until/);
      assert.match(renderFollowUps(f.store, f.campaign.id), /Approved\. Sending unlocks [A-Z][a-z]{2} [0-9]{1,2}, [0-9]{4}/);
      f.db.prepare("UPDATE outreach SET sent_at = ? WHERE id = ?").run(new Date(Date.now() - 7 * 86_400_000).toISOString(), first.id);
      await f.sending.sendApproved(second.id, expected);
      const payload = JSON.parse(String(f.requests.at(-1)!.body)) as { raw: string; threadId?: string };
      assert.equal(payload.threadId, "thread-1");
      assert.match(Buffer.from(payload.raw, "base64url").toString("utf8"), new RegExp(`In-Reply-To: <${f.firstDelivery.id}@outbound-agent.local>`));
      const html = renderFollowUps(f.store, f.campaign.id);
      assert.match(html, /Sequence complete/);
      assert.doesNotMatch(html, /Mark as replied/);
      assert.throws(() => validateRequest(f.store, request), /has no draft yet/);
    } finally { f.db.close(); }
  });

  it("cancels Follow-up 2 when the prospect replies after Follow-up 1", async () => {
    const f = await sentFixture();
    try {
      const first = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_1" });
      f.store.approveOutreachForSending(first.id);
      f.backdate(7);
      await f.sending.sendApproved(first.id, { fromEmail: sender, toEmail: "pat@example.com", subject: first.subject, body: first.body });
      const second = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_2" });
      f.store.approveOutreachForSending(second.id);
      f.store.markOutreachReplied(f.first.id);
      assert.throws(() => f.store.assertReadyToSend(second.id), /replied/);
      assert.equal(f.store.nextFollowUpStep(f.first.id), undefined);
      assert.match(renderFollowUps(f.store, f.campaign.id), /Replied/);
    } finally { f.db.close(); }
  });

  it("sends a threaded test follow-up to the original test recipient", async () => {
    const f = await sentFixture();
    try {
      const parent = await f.sending.sendTest("me@example.net", "22222222-2222-4222-8222-222222222222", sender);
      const reply = await f.sending.sendTestFollowUp(parent.id, "33333333-3333-4333-8333-333333333333", sender);
      assert.equal(reply.kind, "TEST");
      assert.equal(reply.toEmail, "me@example.net");
      assert.equal(reply.subject, `Re: ${parent.subject}`);
      assert.equal(reply.body, TEST_FOLLOW_UP_BODY);
      const payload = JSON.parse(String(f.requests.at(-1)!.body)) as { raw: string; threadId?: string };
      assert.equal(payload.threadId, "thread-1");
      assert.match(Buffer.from(payload.raw, "base64url").toString("utf8"), new RegExp(`In-Reply-To: <${parent.id}@outbound-agent.local>`));
      await assert.rejects(f.sending.sendTestFollowUp(f.firstDelivery.id, "44444444-4444-4444-8444-444444444444", sender), /sent test email/);
    } finally { f.db.close(); }
  });

  it("blocks follow-ups whose recipient or transport differs from the first email", async () => {
    const f = await sentFixture();
    try {
      const followUp = f.store.createFollowUp({ outreachId: f.first.id, body: "FOLLOW_UP_BODY" });
      f.store.approveOutreachForSending(followUp.id);
      f.backdate(7);
      const expected = { fromEmail: sender, toEmail: "pat@example.com", subject: followUp.subject, body: followUp.body };
      await assert.rejects(f.sending.sendApproved(followUp.id, { ...expected, toEmail: "other@example.com" }), /first email went to/);
      f.db.prepare("UPDATE email_deliveries SET provider = 'mcp' WHERE id = ?").run(f.firstDelivery.id);
      await assert.rejects(f.sending.sendApproved(followUp.id, expected), /sent with mcp/);
      assert.equal(f.requests.length, 1);
    } finally { f.db.close(); }
  });
});
