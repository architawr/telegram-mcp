import type { ToolInfo } from './index.js';
import type { CampaignManager } from '../campaign/campaign-manager.js';

export const campaignTools: ToolInfo[] = [
  {
    name: 'campaign_prepare',
    description: `Prepare and freeze a consent-based Telegram campaign without sending anything.

Every recipient is resolved to a stable numeric Telegram user ID. Private users and bots are accepted; groups, channels, duplicate recipients, recipients on the owner stop list, unresolved peers, and more than the configured hard limit are rejected. Every exact recipient/text pair is hashed and stored in an immutable manifest, together with whether that recipient is a bot: a bot is always paced as an existing contact, while for a human the pace depends on whether a dialog already exists when the message goes out.

This does NOT start sending. Show the returned summary to the owner before calling campaign_start.`,
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Short campaign name (3-120 characters).',
        },
        purpose: {
          type: 'string',
          description: 'Concrete business purpose, recorded in the frozen manifest and in the journal (10-500 characters).',
        },
        consentBasis: {
          type: 'string',
          description: 'Why these recipients expect or consented to these messages. Unsolicited outreach is prohibited (10-500 characters).',
        },
        jobs: {
          type: 'array',
          description: 'Exact one-message-per-recipient delivery manifest.',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              chatId: {
                type: 'string',
                description: 'Positive numeric Telegram user ID or @username of a private user or a bot. It is resolved and frozen to a numeric ID at preparation.',
              },
              text: {
                type: 'string',
                description: 'Exact final message text. It cannot be modified after preparation.',
              },
              reference: {
                type: 'string',
                description: 'Optional owner-facing CRM/list reference (max 160 characters).',
              },
            },
            required: ['chatId', 'text'],
          },
        },
        expiresInMinutes: {
          type: 'number',
          description: 'Capability lifetime after the campaign starts (default 120, min 5, max 480).',
          default: 120,
        },
        minIntervalMs: {
          type: 'number',
          description: 'Minimum delay between attempts (default 3000, min 1500, max 60000).',
          default: 3000,
        },
        maxConsecutiveFailures: {
          type: 'number',
          description: 'Pause automatically after this many definitive consecutive failures (default 3, max 20).',
          default: 3,
        },
      },
      required: ['name', 'purpose', 'consentBasis', 'jobs'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'campaign_start',
    description: `Start the background worker for a previously frozen campaign.

The manifest hash is verified before and after the owner check, so the recipient/text pairs that are about to be sent are exactly the ones campaign_prepare returned. Starting also fails closed on a wrong account, an active FLOOD_WAIT, a pending restart requirement, or a campaign that is no longer startable.

The resulting capability cannot add recipients, change text, exceed limits, survive process restart, bypass the stop list, or automatically retry an ambiguous delivery. Every job is paced by the class of its own recipient.`,
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: {
          type: 'string',
          description: 'UUID returned by campaign_prepare.',
        },
      },
      required: ['campaignId'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'campaign_status',
    description: 'Get campaign state, immutable manifest hash, counts, expiration, stop reason, and recent delivery outcomes.',
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string', description: 'Campaign UUID.' },
      },
      required: ['campaignId'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'campaign_pause',
    description: 'Immediately stop taking new jobs from a running campaign. Resuming requires another campaign_start.',
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string', description: 'Campaign UUID.' },
        reason: { type: 'string', description: 'Optional pause reason.' },
      },
      required: ['campaignId'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'campaign_cancel',
    description: 'Cancel all still-pending jobs permanently. Already sent or ambiguous jobs are never retried.',
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: { type: 'string', description: 'Campaign UUID.' },
        reason: { type: 'string', description: 'Optional cancellation reason.' },
      },
      required: ['campaignId'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

function textResult(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
  };
}

export async function handleCampaignTools(
  name: string,
  args: any,
  manager: CampaignManager,
) {
  try {
    switch (name) {
      case 'campaign_prepare':
        return textResult(await manager.prepare(args));
      case 'campaign_start':
        return textResult(await manager.start(args.campaignId));
      case 'campaign_status':
        return textResult(manager.status(args.campaignId));
      case 'campaign_pause':
        return textResult(manager.pause(args.campaignId, args.reason));
      case 'campaign_cancel':
        return textResult(manager.cancel(args.campaignId, args.reason));
      default:
        throw new Error(`Unknown campaign tool: ${name}`);
    }
  } catch (error: any) {
    return {
      content: [{ type: 'text' as const, text: `Campaign operation refused: ${error?.message || String(error)}` }],
      isError: true,
    };
  }
}
