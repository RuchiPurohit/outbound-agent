import type { CampaignSequence, ClientSetup, FieldValue } from "../prompts/clientSetup.js";

export type CampaignStatus = "DRAFT" | "ACTIVE" | "PAUSED" | "COMPLETED";
export type ReviewStatus = "DISCOVERED" | "APPROVED" | "REJECTED";
export type ChatFeatureStatus = "PRESENT" | "NO_PUBLIC_EVIDENCE" | "UNKNOWN";
export type ChatImplementation = "HOMEGROWN" | "VENDOR" | "EXTERNAL" | "NONE_FOUND" | "UNKNOWN";
export interface CompanyScoreBreakdown {
  workflowFit: number;
  chatImplementation: number;
  timingSignal: number;
  teamFit: number;
  stackFit: number;
  liveProduct: number;
}
export type EmailStatus = "UNKNOWN" | "PUBLICLY_LISTED" | "VERIFIED" | "EMAIL_NOT_FOUND";
export type EmailGuessConfidence = "PATTERN_SUPPORTED" | "COMMON_PATTERN" | "AMBIGUOUS";
export type EmailGuessPattern = "firstname" | "firstname.lastname" | "firstnamelastname"
  | "firstinitiallastname" | "firstname_lastname";
/** Self-hosted SMTP mailbox check of a guessed address. Never promotes the guess to VERIFIED. */
export type GuessVerification = "VALID" | "INVALID" | "CATCH_ALL" | "UNKNOWN";
/** PATTERN: inferred locally. TREG_CATCH_ALL: Treg finder result its verifier could only call catch_all. */
export type GuessSource = "PATTERN" | "TREG_CATCH_ALL";
/** Outcome of the one-time Treg recovery after an unsuccessful SMTP check of a guess. */
export type EmailRecoveryOutcome = "VERIFIED" | "CATCH_ALL_CANDIDATE" | "NOT_FOUND";
export type OutreachStatus = "DRAFT" | "APPROVED" | "READY_TO_SEND" | "SENT" | "REPLIED" | "BOUNCED" | "REJECTED";
export type WorkflowRunKind = "COMPANY_DISCOVERY" | "CONTACT_DISCOVERY" | "EMAIL_DISCOVERY"
  | "PROSPECT_RESEARCH" | "EMAIL_GENERATION" | "DRAFT_REWRITE" | "FOLLOW_UP_GENERATION" | "CLIENT_CONTEXT";
export type WorkflowRunStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED";

export interface Campaign {
  id: number;
  name: string;
  segment: string;
  createdAt: string;
  status: CampaignStatus;
  /** The client this campaign sells for; null only before the default client is attached. */
  clientId: number | null;
  /** First-email guidance and the steps after it, for this campaign's segment. */
  sequence: CampaignSequence;
}

/**
 * Where a client input's value came from, when the AI context center set or suggested it.
 * An input with no entry was entered or confirmed by the user.
 */
export interface FieldContext {
  /**
   * AI: the input holds an AI-filled value awaiting confirmation. SUGGESTED: the user's value is
   * kept and `value` is the AI's alternative. NOT_FOUND: research could not support it; see `reason`.
   */
  state: "AI" | "SUGGESTED" | "NOT_FOUND";
  reason?: string;
  sources: string[];
  value?: FieldValue;
  runId: number | null;
  at: string;
}

export interface ClientContext {
  /** Keyed by "<section>.<key>". */
  fields: Record<string, FieldContext>;
}

/** A client whose product is sold, with its per-stage prompt inputs. */
export interface Client {
  id: number;
  name: string;
  setup: ClientSetup;
  context: ClientContext;
  createdAt: string;
  updatedAt: string;
}

export interface Company {
  id: number;
  campaignId: number;
  name: string;
  domain: string;
  location: string | null;
  locationSourceUrl: string | null;
  employeeCount: number | null;
  employeeCountRange: string | null;
  employeeCountSourceUrl: string | null;
  engineeringHeadcount: number | null;
  engineeringHeadcountSourceUrl: string | null;
  score: number | null;
  scoreBreakdown: CompanyScoreBreakdown | null;
  reason: string | null;
  salesThesis: string | null;
  chatFeatureStatus: ChatFeatureStatus;
  chatFeatureSourceUrl: string | null;
  chatImplementation: ChatImplementation;
  chatVendorName: string | null;
  chatImplementationSourceUrl: string | null;
  /** Mail domain staff use when it differs from the website domain; null means `domain`. */
  emailDomain: string | null;
  emailDomainSourceUrl: string | null;
  emailDomainBasis: string | null;
  /** When a search for the real mail domain started (website domain has no MX); runs once. */
  emailDomainCheckedAt: string | null;
  status: ReviewStatus;
  createdAt: string;
}

export interface Contact {
  id: number;
  companyId: number;
  name: string;
  title: string | null;
  roleCategory: string | null;
  roleScore: number | null;
  linkedinUrl: string | null;
  email: string | null;
  emailStatus: EmailStatus;
  guessedEmail: string | null;
  guessedEmailPattern: EmailGuessPattern | null;
  guessedEmailConfidence: EmailGuessConfidence | null;
  guessedEmailBasis: string | null;
  guessedEmailSourceUrl: string | null;
  guessedEmailVerification: GuessVerification | null;
  guessedEmailVerificationDetail: string | null;
  guessedEmailVerifiedAt: string | null;
  guessedEmailSource: GuessSource | null;
  emailRecoveryStartedAt: string | null;
  emailRecoveryOutcome: EmailRecoveryOutcome | null;
  emailRecoveryNotes: string | null;
  /** Last Treg provider error (credits, quota, outage); the contact is queued for retry. */
  emailRecoveryError: string | null;
  /** Addresses offered to the last SMTP check; null for checks that predate multi-pattern probing. */
  guessedEmailCandidatesChecked: number | null;
  /** When the one-time public pattern-evidence search was started for this contact. */
  patternEvidenceCheckedAt: string | null;
  status: ReviewStatus;
}

export interface ResearchRecord {
  id: number;
  companyId: number;
  contactId: number | null;
  signal: string;
  sourceUrl: string;
  notes: string | null;
}

export interface Outreach {
  id: number;
  contactId: number;
  subject: string;
  body: string;
  status: OutreachStatus;
  sentAt: string | null;
  gmailThreadId: string | null;
  researchId: number | null;
  reviewedAt: string | null;
  approvedRecipient: string | null;
  approvedSubject: string | null;
  approvedBody: string | null;
  /** First-touch outreach this follow-up replies to; null for a first touch. */
  followUpOf: number | null;
  /** 1 or 2 for follow-ups in the first touch's thread; null for a first touch. */
  followUpStep: FollowUpStep | null;
  /** When a delivery-failure notice for this sent email was recorded. */
  bouncedAt: string | null;
  /** The bounce notice's sender, date, and reason. */
  bounceDetail: string | null;
}

/** A step after the first email in a campaign's sequence, 1-based. */
export type FollowUpStep = number;

export type DeliveryStatus = "PREPARING" | "SENDING" | "SENT" | "FAILED" | "UNCERTAIN";

/** An address that replied "not interested": never researched, drafted, approved, or sent to again. */
export interface Suppression {
  id: number;
  email: string;
  reason: "NOT_INTERESTED";
  note: string | null;
  createdAt: string;
}

export interface EmailDelivery {
  id: string;
  provider: string;
  outreachId: number | null;
  kind: "OUTREACH" | "TEST";
  fromEmail: string;
  toEmail: string;
  subject: string;
  body: string;
  status: DeliveryStatus;
  providerReceipt: string | null;
  gmailMessageId: string | null;
  gmailThreadId: string | null;
  /** Mailbox folder and UID of the stored sent copy, when the provider reports them. */
  sentFolder: string | null;
  sentUid: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface ProspectResearch {
  contactId: number;
  status: "READY" | "NO_SIGNAL";
  strongestResearchId: number | null;
  painHypothesis: string | null;
  relevance: string | null;
  notes: string | null;
  researchedAt: string;
}

export interface WorkflowRun {
  id: number;
  /** Null only for client-level runs (CLIENT_CONTEXT), which set clientId instead. */
  campaignId: number | null;
  clientId: number | null;
  kind: WorkflowRunKind;
  status: WorkflowRunStatus;
  details: string | null;
  output: string;
  error: string | null;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
