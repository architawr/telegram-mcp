export type CampaignState =
  | 'prepared'
  | 'running'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'expired';

export type JobState =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'ambiguous'
  | 'suppressed'
  | 'cancelled';

export interface CampaignJobInput {
  chatId: string;
  text: string;
  reference?: string;
}

export interface CampaignPrepareInput {
  name: string;
  purpose: string;
  consentBasis: string;
  jobs: CampaignJobInput[];
  expiresInMinutes?: number;
  minIntervalMs?: number;
  maxConsecutiveFailures?: number;
}

export interface ResolvedCampaignJob {
  ordinal: number;
  peerId: string;
  username: string | null;
  displayName: string;
  reference: string | null;
  text: string;
  payloadHash: string;
  /**
   * Frozen at preparation time, because the pace class of a job is a property
   * of that job and not of the campaign around it (DESIGN §5.1). A bot is
   * always `soft`; whether a human already has a dialog with us is decided at
   * delivery time and cannot be frozen here.
   */
  isBot: boolean;
}

export interface CampaignManifest {
  ownerId: string;
  name: string;
  purpose: string;
  consentBasis: string;
  expiresInMinutes: number;
  minIntervalMs: number;
  maxConsecutiveFailures: number;
  jobs: ResolvedCampaignJob[];
}

export interface CampaignRecord {
  id: string;
  owner_id: string;
  name: string;
  purpose: string;
  consent_basis: string;
  manifest_hash: string;
  state: CampaignState;
  created_at: number;
  authorized_at: number | null;
  expires_at: number | null;
  expires_in_minutes: number;
  min_interval_ms: number;
  max_consecutive_failures: number;
  total_jobs: number;
  stop_reason: string | null;
}

export interface CampaignJobRecord {
  campaign_id: string;
  ordinal: number;
  peer_id: string;
  username: string | null;
  display_name: string;
  reference: string | null;
  text: string;
  payload_hash: string;
  /** SQLite has no boolean: 0 or 1. */
  is_bot: number;
  state: JobState;
  telegram_message_id: number | null;
  attempted_at: number | null;
  sent_at: number | null;
  error: string | null;
}

export interface CampaignCapability {
  campaignId: string;
  ownerId: string;
  manifestHash: string;
  expiresAt: number;
}
