import type { ToolInfo } from './index.js';
import { describeError } from '../policy/telegram-policy.js';
import type { CampaignManager } from '../campaign/campaign-manager.js';

export const accountTools: ToolInfo[] = [
  {
    name: 'telegram_authorization_status',
    description: `Verify that this MCP is connected to the Telegram account explicitly authorized by its owner.

This tool never returns API credentials, session keys, login codes, or 2FA data. It fails closed unless the connected numeric Telegram user ID matches the ownerId declared in the installation-local config.json.`,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    // Renamed from campaign_security_status in stage 5: nothing it reports is
    // about a campaign (DESIGN §6.1).
    name: 'telegram_account_status',
    description: `Report the state of the account itself: local database integrity, the delivery limits in force, how much of each daily ceiling the last 24 hours consumed, and any account-wide block or restart requirement currently standing.

Does not expose API credentials, session data, or message text.`,
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

export async function handleAccountTools(
  name: string,
  _args: unknown,
  manager: CampaignManager,
) {
  // Local state only, and no Telegram round trip: it must stay answerable
  // while the account is under a FLOOD_WAIT, which is exactly when the owner
  // needs to know how long the block has left to run.
  if (name === 'telegram_account_status') {
    try {
      return {
        content: [{ type: 'text', text: JSON.stringify(manager.integrityStatus(), null, 2) }],
      };
    } catch (error: any) {
      return {
        content: [{ type: 'text', text: `Telegram account status failed: ${describeError(error)}` }],
        isError: true,
      };
    }
  }

  if (name !== 'telegram_authorization_status') {
    throw new Error(`Unknown account tool: ${name}`);
  }

  try {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(await manager.authorizationStatus(), null, 2),
        },
      ],
    };
  } catch (error: any) {
    return {
      content: [{ type: 'text', text: `Telegram authorization check failed: ${describeError(error)}` }],
      isError: true,
    };
  }
}
