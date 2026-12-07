import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SqliteDatabase } from "../db/database.js";
import { OutboundStore, WorkflowError } from "../db/store.js";
import type { Client, WorkflowRun } from "../db/types.js";
import {
  allFields, MANUAL_ONLY_FIELDS, PROFILE_RESEARCH_FIELDS, SOURCED_FIELDS, STANDARD_FIELDS, isBlankValue,
} from "../prompts/clientSetup.js";
import { spawnCodexRun, type RunnerDependencies } from "./runner.js";

const KIND_HINT = { text: "string", textarea: "string (may contain newlines)", list: "array of strings", number: "integer", checkbox: "true or false" } as const;

/** Validates the website and extra pages a context run reads. */
export function checkContextUrls(website: string, extra: string[]): { website: string; extra: string[] } {
  const url = (value: string) => {
    const trimmed = value.trim();
    if (!/^https?:\/\/[^\s/]+\.[^\s]+$/.test(trimmed) || trimmed.length > 500) throw new WorkflowError(`Not a valid website URL: ${trimmed || "(empty)"}`);
    return trimmed;
  };
  const pages = extra.map((value) => value.trim()).filter(Boolean);
  if (pages.length > 10) throw new WorkflowError("Add at most 10 extra pages");
  return { website: url(website), extra: pages.map(url) };
}

/** The instructions Codex follows to fill a client's inputs from its website. */
export function buildContextBrief(client: Client, runId: number, website: string, extra: string[], databasePath: string): string {
  const stateOf = (id: string, value: unknown) => client.context.fields[id]?.state === "AI" ? "AI-filled (replace freely)"
    : isBlankValue(value as never) ? "blank" : "set by the user (your value becomes a suggestion)";
  const checklist = PROFILE_RESEARCH_FIELDS.map((id, index) => {
    const entry = allFields().find((item) => item.id === id)!;
    return `${index + 1}. \`${entry.field.key}\`: **${entry.field.label}** (${KIND_HINT[entry.field.kind]}; ${stateOf(id, client.setup.profile[entry.field.key])}${SOURCED_FIELDS.has(id) ? "; needs sources" : ""}). ${entry.field.research ?? ""}`;
  }).join("\n");
  const rows = allFields().filter(({ id }) => !MANUAL_ONLY_FIELDS.has(id) && !PROFILE_RESEARCH_FIELDS.includes(id)).map(({ id, section, field }) => {
    const context = client.context.fields[id];
    const state = context?.state === "AI" ? "AI-filled (replace freely)"
      : isBlankValue(client.setup[section.id][field.key]) ? "blank" : "set by the user (your value becomes a suggestion)";
    const notes = [field.help, SOURCED_FIELDS.has(id) ? "factual: needs sources" : "", STANDARD_FIELDS.has(id) ? "standard: skip unless the site clearly needs something different" : ""]
      .filter(Boolean).join("; ");
    return `| \`${section.id}\` | \`${field.key}\` | ${section.title}: ${field.label.replaceAll("|", "/")} | ${KIND_HINT[field.kind]} | ${state} | ${notes.replaceAll("|", "/")} |`;
  }).join("\n");
  return `# Client context from website: ${client.name}

<!-- Generated for workflow run ${runId}. -->

Fill this client's setup from its own website so its documents and stage prompts describe it.
Client ID: ${client.id}. Workflow run ID: ${runId}. SQLite file: ${databasePath}.

## Read

- Website: ${website}
${extra.map((page) => `- Also read: ${page}`).join("\n")}

Read the client's own pages with web search: home, product or features, pricing, docs, changelog,
integrations, customers or case studies, about, and careers. Third-party pages may support company
knowledge only, never capabilities.

## Rules

- Overview, highlighted products, how it works, pricing, competitors, social proof, CTA,
  capabilities, not-yet-available items, official sources, and demo are facts. Use only what the
  pages you read state, and give every one its source URLs. Competitors may also come from
  reputable third-party listings (G2, Capterra), cited.
- Capabilities are what the product does today. Roadmap, beta, waitlist, or "coming soon" items go in
  not-yet-available. Never infer certifications, security, scale, pricing, customers, or results.
- Targeting, qualification, scoring, roles, signals, tone, and email inputs are your best reasoning
  from the site about who buys this product and why. Base them on what you read and list the pages
  that informed them as sources.
- Follow-up templates: write them in the client's voice with placeholders such as <first name>,
  <Company>, and <the idea from the first email>, and end with the lines \`<sender name>\` and the
  product website. Never invent a demo link; use one only if the site has it.
- Skip an input you cannot support instead of guessing. Never fill the sender name.
- Do not change campaigns, companies, contacts, outreach, or approval states. Do not send anything.

## Company profile checklist (every point is required)

Research and answer every point below, in this order. Each one must end up either filled (in
\`entries\`) or reported in \`notFound\` with the reason you could not support it, for example
"No pricing page; pricing is sales-led". The save is refused while any point is neither. Reasons
are shown to the user and added to Research limitations, so be specific about what you checked.

${checklist}

## Save

Save everything in one call, in a Node script using the compiled store:

\`\`\`js
import { openDatabase } from "./dist/src/db/database.js";
import { OutboundStore } from "./dist/src/db/store.js";
const store = new OutboundStore(openDatabase(${JSON.stringify(databasePath)}));
console.log(store.applyClientContext(${client.id}, [
  { section: "profile", key: "productSummary", value: "…", sources: ["https://…"] },
  // one entry per input you can support
], ${runId}, [
  { section: "profile", key: "socialProof", reason: "No customers, case studies, or testimonials on the site" },
  // every company-profile point you could not support, with the reason
]));
\`\`\`

An input that is blank or AI-filled takes your value and is marked AI-filled for the user to
confirm; an input the user set keeps its value and shows yours as a suggestion. The call refuses
unknown inputs, wrong value types, factual inputs without sources, and any company-profile point
missing from both lists; fix and call it again.

End with a short report: inputs filled, inputs suggested, company-profile points not found and why,
other inputs skipped and why.

## Other inputs (fill what the site supports)

| section | key | input | value type | current state | notes |
| --- | --- | --- | --- | --- | --- |
${rows}
`;
}

/**
 * Starts a Codex run that reads a client's website and fills its setup through
 * applyClientContext. Only one workflow runs at a time.
 */
export function launchClientContext(
  db: SqliteDatabase, input: { clientId: number; website: string; extraUrls?: string[] },
  dependencies: RunnerDependencies = {},
): WorkflowRun {
  const store = new OutboundStore(db);
  const client = store.getClient(input.clientId);
  if (!client) throw new WorkflowError("Client not found");
  const { website, extra } = checkContextUrls(input.website, input.extraUrls ?? []);
  const databasePath = process.env.OUTBOUND_DB_PATH ?? "data/outbound.sqlite";
  const dir = join(dependencies.runsRoot ?? "data/runs", `client-${client.id}-context-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const briefPath = join(dir, "context-brief.md");
  const run = store.createWorkflowRun({ clientId: client.id, kind: "CLIENT_CONTEXT",
    details: JSON.stringify({ clientId: client.id, website, extraUrls: extra, brief: briefPath }) });
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(briefPath, buildContextBrief(client, run.id, website, extra, databasePath));
  } catch (error) {
    store.startWorkflowRun(run.id);
    store.failWorkflowRun(run.id, `Unable to write the context brief: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
  const prompt = [
    `Read AGENTS.md, then ${briefPath} and follow it to fill client ${client.id}'s setup from its website.`,
    `Use SQLite file ${databasePath}.`,
    "Save only through applyClientContext. Do not change source code, schemas, runbooks, campaigns, contacts, outreach, or approval states.",
    "Never send messages, read .env files, OAuth credential files, or tokens.",
    "Complete the workflow; do not merely explain how to do it.",
  ].join(" ");
  spawnCodexRun(store, run, prompt, dependencies);
  return store.getWorkflowRun(run.id)!;
}
