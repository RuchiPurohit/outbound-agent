import type { OutboundStore } from "../db/store.js";
import type { Client, FieldContext } from "../db/types.js";
import {
  buildDocument, buildStagePrompt, DOCUMENT_IDS, DOCUMENTS, getSection, missingInputs, SECTIONS, STAGE_DOCUMENTS, STAGE_IDS,
  type DocumentId, type SetupField, type SetupSection, type StageId,
} from "../prompts/clientSetup.js";

const escapeHtml = (value: unknown): string => String(value ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#039;");

const slugOf = (client: Client): string =>
  client.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `client-${client.id}`;

/** File name for a downloaded stage prompt, e.g. `convokit-company-discovery.md`. */
export function promptFileName(client: Client, stageId: StageId): string {
  return `${slugOf(client)}-${stageId}.md`;
}

/** File name for a downloaded client document, e.g. `convokit-ICP.md`. */
export function documentFileName(client: Client, documentId: DocumentId | "profile"): string {
  return `${slugOf(client)}-${getSection(documentId)!.fileName}`;
}

const isStage = (id: string): id is StageId => (STAGE_IDS as readonly string[]).includes(id);
const isDocument = (id: string): id is DocumentId => (DOCUMENT_IDS as readonly string[]).includes(id);

const hostOf = (url: string): string => { try { return new URL(url).host.replace(/^www\./, ""); } catch { return url; } };
const sourceLinks = (sources: string[]): string => sources.length
  ? ` from ${sources.slice(0, 4).map((url) => `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(hostOf(url))}</a>`).join(", ")}${sources.length > 4 ? ` +${sources.length - 4}` : ""}`
  : " (standard default)";

/** The AI-filled mark or pending suggestion shown under an input, with its actions. */
function contextNote(clientId: number, id: string, field: SetupField, context: FieldContext | undefined): string {
  if (!context) return "";
  if (context.state === "NOT_FOUND") {
    return `<div class="ai-note"><span class="badge UNKNOWN">Not found by AI</span><span>${escapeHtml(context.reason)}</span></div>`;
  }
  const action = (path: string, name: string, label: string, primary = false) =>
    `<button type="submit" class="${primary ? "" : "secondary "}tiny" formaction="/clients/${clientId}/context/${path}" formnovalidate name="${name}" value="${escapeHtml(id)}">${label}</button>`;
  if (context.state === "AI") {
    return `<div class="ai-note"><span class="badge AI">AI-filled</span><span>${sourceLinks(context.sources)}</span>${action("confirm", "field", "Confirm")}</div>`;
  }
  const value = context.value;
  const shown = Array.isArray(value) ? value.join("\n") : String(value ?? "");
  return `<div class="ai-note suggestion"><div><span class="badge AI">AI suggestion</span><span>${sourceLinks(context.sources)}</span>${action("suggestion", "use", "Use suggestion", true)}${action("suggestion", "dismiss", "Dismiss")}</div><pre>${escapeHtml(shown)}</pre></div>`;
}

function fieldInput(field: SetupField, value: unknown, note = ""): string {
  const name = `name="${escapeHtml(field.key)}"`;
  const help = field.help ? `<small class="field-help">${escapeHtml(field.help)}</small>` : "";
  if (field.kind === "checkbox") {
    return `<label class="inline setup-check"><input type="checkbox" ${name} value="yes"${value === true ? " checked" : ""}> ${escapeHtml(field.label)}</label>${help}${note}`;
  }
  let control: string;
  if (field.kind === "number") {
    control = `<input type="number" ${name} value="${escapeHtml(value)}" min="${field.min ?? 0}" max="${field.max ?? 10000}" required style="max-width:140px">`;
  } else if (field.kind === "text") {
    control = `<input ${name} value="${escapeHtml(value)}" maxlength="1000"${field.placeholder ? ` placeholder="${escapeHtml(field.placeholder)}"` : ""}>`;
  } else {
    const text = field.kind === "list" ? (value as string[]).join("\n") : String(value ?? "");
    const rows = Math.min(14, Math.max(3, text.split("\n").length + 1));
    control = `<textarea ${name} rows="${rows}" maxlength="60000"${field.kind === "list" ? ' class="list-input"' : ""}${field.placeholder ? ` placeholder="${escapeHtml(field.placeholder)}"` : ""}>${escapeHtml(text)}</textarea>`;
  }
  const hint = field.kind === "list" ? `<small class="field-help">One per line.${field.help ? ` ${escapeHtml(field.help)}` : ""}</small>` : help;
  return `<label${note ? ' class="has-ai"' : ""}><span>${escapeHtml(field.label)}</span>${control}${hint}</label>${note}`;
}

function statusBadge(missing: string[]): string {
  return missing.length
    ? `<span class="badge PENDING" title="${escapeHtml(missing.join(", "))}">${missing.length} input(s) missing</span>`
    : '<span class="badge COMPLETED">Complete</span>';
}

function sectionCard(client: Client, section: SetupSection, step: number | string, open: boolean): string {
  const values = client.setup[section.id];
  const missing = missingInputs(section.id, client.setup);
  const nameField = section.id === "profile"
    ? `<label><span>Client name</span><input name="clientName" value="${escapeHtml(client.name)}" maxlength="200" required></label>` : "";
  const contextFor = (key: string) => client.context.fields[`${section.id}.${key}`];
  const fields = section.fields.map((field, index) => {
    const heading = field.group && field.group !== section.fields[index - 1]?.group ? `<h4 class="field-group">${escapeHtml(field.group)}</h4>` : "";
    return heading + fieldInput(field, values[field.key], contextNote(client.id, `${section.id}.${field.key}`, field, contextFor(field.key)));
  }).join("");
  const aiFilled = section.fields.filter((field) => contextFor(field.key)?.state === "AI").length;
  const suggested = section.fields.filter((field) => contextFor(field.key)?.state === "SUGGESTED").length;
  const aiBadges = `${aiFilled ? `<span class="badge AI">${aiFilled} AI-filled</span>` : ""}${suggested ? `<span class="badge AI">${suggested} suggestion(s)</span>` : ""}`;
  const confirmAll = aiFilled
    ? `<button type="submit" class="secondary" formaction="/clients/${client.id}/context/confirm" formnovalidate name="section" value="${section.id}">Confirm all ${aiFilled} AI-filled</button>` : "";
  const id = section.id;
  const generated = isStage(id)
    ? { label: "Generated prompt", text: buildStagePrompt(id, client.setup), href: `/clients/${client.id}/prompts/${id}.md` }
    : isDocument(id) || id === "profile"
      ? { label: `Generated ${section.fileName}`, text: buildDocument(id, client.setup), href: `/clients/${client.id}/docs/${id}.md` }
      : undefined;
  const previewId = `generated-${id}`;
  const preview = generated
    ? `<details class="prompt-preview"><summary>${escapeHtml(generated.label)}</summary><div class="actions" style="margin:10px 0"><button type="button" class="secondary" data-copy="${previewId}">Copy</button><a class="button secondary" href="${generated.href}">Download .md</a></div><pre id="${previewId}">${escapeHtml(generated.text)}</pre></details>`
    : "";
  const reads = isStage(id) && STAGE_DOCUMENTS[id].length
    ? ` Reads the client's ${STAGE_DOCUMENTS[id].map((doc) => getSection(doc)!.fileName).join(" and ")}.` : "";
  const source = section.source
    ? `<p class="muted field-help">${id === "email-discovery" ? `Used alongside <code>${escapeHtml(section.source)}</code>, whose procedure is the same for every client.` : `Replaces <code>${escapeHtml(section.source)}</code> in this client's workflow runs.`}${reads}</p>` : "";
  const kind = isDocument(id) ? " doc" : isStage(id) ? " stage" : "";
  return `<details class="card setup-section${kind}" id="section-${section.id}"${open ? " open" : ""}><summary><span class="step-no">${step}</span><span class="setup-title"><strong>${escapeHtml(section.title)}</strong><small>${escapeHtml(section.summary)}</small></span>${aiBadges}${statusBadge(missing)}</summary>${source}${section.id === "follow-up-generation" ? '<p class="muted field-help">These rules apply to every follow-up email. Follow-up 1 and Follow-up 2 below are the default email steps every new campaign starts with; each campaign can then change its own steps on its <strong>Sequence</strong> tab, or reset them to these defaults.</p>' : ""}<form method="post" action="/clients/${client.id}/sections/${section.id}">${nameField}${fields}<div class="actions"><button>Save ${escapeHtml(section.title.toLowerCase())}</button>${confirmAll}</div></form>${preview}</details>`;
}

/** Counts of inputs the AI filled (awaiting confirmation) and suggestions awaiting a decision. */
export function contextCounts(client: Client): { aiFilled: number; suggested: number } {
  const states = Object.values(client.context.fields).map(({ state }) => state);
  return { aiFilled: states.filter((state) => state === "AI").length, suggested: states.filter((state) => state === "SUGGESTED").length };
}

/** Generate-from-website form, run status, and what still needs the user's review. */
function contextCenter(store: OutboundStore, client: Client): string {
  const runs = store.listClientWorkflowRuns(client.id);
  const active = store.listWorkflowRuns().find(({ status }) => status === "RUNNING" || status === "PENDING");
  const mine = active?.clientId === client.id;
  const last = runs[0];
  const { aiFilled, suggested } = contextCounts(client);
  const website = String(client.setup.profile.productWebsite ?? "");
  const capabilitiesPending = client.context.fields["profile.capabilities"]?.state === "AI";
  const lastRun = last
    ? `<details class="context-run"><summary>Last run: <span class="badge ${last.status}">${last.status.toLowerCase()}</span> ${escapeHtml(new Date(last.requestedAt).toLocaleString())}${last.error ? ` · ${escapeHtml(last.error)}` : ""}</summary><pre>${escapeHtml(last.output.slice(-6000) || "No output yet.")}</pre></details>` : "";
  return `<section class="context-center" id="context-center"><div class="cardhead"><div><span class="eyebrow">AI context center</span><h3>Fill this client from its website</h3></div><div class="actions">${aiFilled ? `<span class="badge AI">${aiFilled} AI-filled to confirm</span>` : ""}${suggested ? `<span class="badge AI">${suggested} suggestion(s)</span>` : ""}</div></div><p class="muted field-help" style="margin-top:0">Codex reads the website and fills every input below: profile, documents, and stages. AI-filled inputs are marked with their sources; edit them or click Confirm. Inputs you set yourself are never overwritten: a different finding appears beside them as a suggestion. The sender name is always yours to fill.</p>${capabilitiesPending ? '<div class="notice"><strong>Email drafting is paused for this client</strong> until you confirm its capabilities under Client profile, so no email claims something the product owner has not confirmed.</div>' : ""}${mine ? '<div class="notice">Reading the website… this page refreshes every 3s. Inputs fill in when the run finishes, usually within a few minutes.</div>' : ""}<form method="post" action="/clients/${client.id}/context" class="context-form"><label><span>Website</span><input name="website" value="${escapeHtml(website)}" placeholder="https://example.com" required maxlength="500"></label><label><span>Extra pages (optional, one per line)</span><textarea name="extraUrls" rows="2" maxlength="5000" placeholder="https://example.com/pricing&#10;https://docs.example.com"></textarea></label><button ${active ? "disabled" : ""}>${runs.length ? "Refresh context from website" : "Generate context from website"}</button>${active && !mine ? '<small class="field-help">Another workflow is running; try again when it finishes.</small>' : ""}</form>${lastRun}</section>`;
}

function clientDetail(store: OutboundStore, client: Client, openSection: string | null): string {
  const campaigns = store.listCampaigns().filter(({ clientId }) => clientId === client.id);
  const chip = (section: SetupSection, mark: string, kind: "doc" | "stage") => {
    const missing = missingInputs(section.id, client.setup).length;
    return `<a class="funnel-step ${kind}${missing ? " todo" : ""}" href="#section-${section.id}"${missing ? ` title="${missing} input(s) missing"` : ""}><span>${mark}</span>${escapeHtml(section.fileName ?? section.title)}</a>`;
  };
  const stages = SECTIONS.filter(({ id }) => id !== "profile");
  const funnel = `<div class="funnel-row"><span class="funnel-label">Documents</span><div class="funnel-chips">${DOCUMENTS.map((section) => chip(section, "D", "doc")).join("")}</div></div><div class="funnel-row"><span class="funnel-label">Stages</span><div class="funnel-chips">${stages.map((section, index) => chip(section, String(index + 1), "stage")).join("")}</div></div>`;
  const sections = `${sectionCard(client, SECTIONS[0]!, "★", openSection === "profile")}<h3 class="group-title">Documents</h3><p class="muted field-help" style="margin:0">Built from the inputs below plus related profile and stage inputs, so nothing is entered twice.</p>${DOCUMENTS.map((section) => sectionCard(client, section, "D", section.id === openSection)).join("")}<h3 class="group-title">Funnel stages</h3>${stages.map((section, index) => sectionCard(client, section, index + 1, section.id === openSection)).join("")}`;
  return `<p class="muted" style="margin-top:0"><span class="eyebrow">Client ${client.id} · updated ${escapeHtml(new Date(client.updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }))}</span><br>Fill in what changes from client to client. Each stage below builds its prompt from these inputs plus the fixed workflow and safety rules the dashboard enforces.</p><div class="actions"><a class="button" href="/campaigns?client=${client.id}">Open campaigns (${campaigns.length})</a><a class="button secondary" href="/campaigns?new=1&amp;client=${client.id}#campaign-detail">New campaign</a></div>${contextCenter(store, client)}<nav class="funnel" aria-label="Funnel stages">${funnel}</nav><div class="setup-sections">${sections}</div>`;
}

function newClientForm(clients: Client[]): string {
  const options = clients.map((client) => `<option value="${client.id}">Copy of ${escapeHtml(client.name)}</option>`).join("");
  return `<p class="muted" style="margin-top:0">Each client has its own inputs for every funnel stage. Start blank, or copy an existing client and change what differs.</p><form method="post" action="/clients" class="new-client-form"><label><span>Client name</span><input name="name" required maxlength="200" placeholder="Acme Analytics"></label><label><span>Start from</span><select name="startFrom"><option value="blank">Blank: fill in every stage</option>${options}</select></label><button>Create client</button></form>`;
}

/**
 * The first page: a collapsible list of clients. Only the expanded client's details are
 * rendered; expanding another client loads the page with that client open.
 */
export function renderClientsPage(store: OutboundStore, url: URL): string {
  const clients = store.listClients();
  const creating = url.searchParams.get("new") === "1" || clients.length === 0;
  const requested = Number(url.searchParams.get("client"));
  const selected = creating ? undefined : clients.find(({ id }) => id === requested);
  const campaigns = store.listCampaigns();
  const items = clients.map((client) => {
    const count = campaigns.filter(({ clientId }) => clientId === client.id).length;
    const missing = [...SECTIONS, ...DOCUMENTS].reduce((total, section) => total + missingInputs(section.id, client.setup).length, 0);
    const open = client.id === selected?.id;
    const { aiFilled } = contextCounts(client);
    const status = `${aiFilled ? `<span class="badge AI">${aiFilled} to confirm</span>` : ""}${missing ? `<span class="badge PENDING">${missing} missing</span>` : '<span class="badge COMPLETED">Ready</span>'}`;
    return `<details class="client-item" id="client-${client.id}"${open ? " open" : ""} data-client="${client.id}"${open ? " data-loaded" : ""}><summary><span class="chevron" aria-hidden="true"></span><strong class="client-name">${escapeHtml(client.name)}</strong><span class="client-meta">${count} campaign(s)</span>${status}</summary><div class="client-body">${open ? clientDetail(store, client, url.searchParams.get("open")) : '<p class="muted">Loading…</p>'}</div></details>`;
  }).join("");
  const newItem = `<details class="client-item new-item" id="new-client"${creating ? " open" : ""}><summary><strong class="client-name">+ New client</strong></summary><div class="client-body">${newClientForm(clients)}</div></details>`;
  return `<section><span class="eyebrow">Step 0 · Client setup</span><h1>Clients</h1><p class="lede">Set up what changes for each client before running campaigns: who to target, how to qualify, and how emails should read.</p></section><section class="card client-list" id="clients"><div class="cardhead"><h2>Clients <span class="badge">${clients.length}</span></h2><span class="muted field-help" style="margin:0">Click a client to open its setup.</span></div>${newItem}${items}</section><script>document.addEventListener('click',function(e){var b=e.target.closest('[data-copy]');if(!b)return;var t=document.getElementById(b.dataset.copy).textContent;navigator.clipboard.writeText(t).then(function(){b.textContent='Copied';setTimeout(function(){b.textContent='Copy'},1500)})});document.addEventListener('toggle',function(e){var d=e.target;if(!d.matches||!d.matches('details.client-item[data-client]')||!d.open||d.hasAttribute('data-loaded'))return;location.href='/?client='+d.dataset.client+'#client-'+d.dataset.client},true);</script>`;
}
