import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OutboundStore } from "../db/store.js";
import type { WorkflowRunKind } from "../db/types.js";
import {
  buildDocument, buildStagePrompt, getSection, STAGE_DOCUMENTS, type DocumentId, type DocumentPaths, type StageId,
} from "../prompts/clientSetup.js";

/** The client's generated stage prompt and documents a workflow run reads instead of docs/ and prompts/. */
export interface ClientRunFiles {
  clientName: string;
  productName: string;
  stage: StageId;
  /** The generated stage prompt for this run. */
  stagePrompt: string;
  /** Generated client documents (PRODUCT.md, ICP.md, EMAIL_RULES.md) this stage reads. */
  documents: DocumentPaths;
}

/** The repository files a client's generated files stand in for, by stage and document. */
export const REPOSITORY_STAGE_PROMPTS: Record<StageId, string> = {
  "company-discovery": "prompts/company-discovery.md",
  "contact-discovery": "prompts/contact-discovery.md",
  "linkedin-profile-research": "prompts/linkedin-profile-research.md",
  "email-discovery": "prompts/email-discovery.md",
  "prospect-research": "prompts/prospect-research.md",
  "email-generation": "prompts/email-generation.md",
  "follow-up-generation": "prompts/follow-up-generation.md",
};
export const REPOSITORY_DOCUMENTS: Record<DocumentId, string> = {
  "doc-product": "docs/PRODUCT.md", "doc-icp": "docs/ICP.md", "doc-email-rules": "docs/EMAIL_RULES.md",
};

const STAGE_FOR_KIND: Record<Exclude<WorkflowRunKind, "CLIENT_CONTEXT">, StageId> = {
  COMPANY_DISCOVERY: "company-discovery",
  CONTACT_DISCOVERY: "contact-discovery",
  EMAIL_DISCOVERY: "email-discovery",
  PROSPECT_RESEARCH: "prospect-research",
  EMAIL_GENERATION: "email-generation",
  DRAFT_REWRITE: "email-generation",
  FOLLOW_UP_GENERATION: "follow-up-generation",
};

/**
 * Writes the campaign's client's stage prompt and documents for one run into `root/<runKey>/`,
 * which also records exactly what Codex was given. Undefined for a campaign without a client.
 */
export function writeClientRunFiles(
  store: OutboundStore,
  request: { campaignId: number; kind: Exclude<WorkflowRunKind, "CLIENT_CONTEXT">; followUpRewrite?: boolean },
  runKey: string,
  root = "data/runs",
): ClientRunFiles | undefined {
  const campaign = store.getCampaign(request.campaignId);
  const client = campaign?.clientId == null ? undefined : store.getClient(campaign.clientId);
  if (!client) return undefined;
  const stage = request.kind === "DRAFT_REWRITE" && request.followUpRewrite ? "follow-up-generation" : STAGE_FOR_KIND[request.kind];
  const dir = join(root, runKey);
  mkdirSync(dir, { recursive: true });
  const documents: DocumentPaths = {};
  for (const id of STAGE_DOCUMENTS[stage]) {
    const path = join(dir, getSection(id)!.fileName!);
    writeFileSync(path, buildDocument(id, client.setup));
    documents[id] = path;
  }
  const stagePrompt = join(dir, `${stage}.md`);
  writeFileSync(stagePrompt, buildStagePrompt(stage, client.setup, documents));
  const productName = String(client.setup.profile.productName ?? "").trim() || client.name;
  return { clientName: client.name, productName, stage, stagePrompt, documents };
}
