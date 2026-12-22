import { accountTools, handleAccountTools } from './account-tools.js';
import { contactsTools, handleContactsTools } from './contacts-tools.js';
import { dialogTools, handleDialogTools } from './dialog-tools.js';
import { folderTools, handleFolderTools } from './folder-tools.js';
import { handleMuteTools, muteTools } from './mute-tools.js';
import { handleMediaTools, mediaTools } from './media-tools.js';
import { messageTools, handleMessageTools } from './message-tools.js';
import { waitTools, handleWaitTools } from './wait-tools.js';
import { describeError } from '../policy/telegram-policy.js';
import type { TelegramPolicy } from '../policy/telegram-policy.js';
import type { MediaAccess } from '../media/media-store.js';
import type { ReadDetail } from '../policy/types.js';
import type { AccountStatus } from '../policy/account-status.js';

export type ToolInfo = {
  name: string;
  description: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  inputSchema: {
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
  };
};

export type ToolContent = {
  type: string;
  /** Set on a `text` item. */
  text?: string;
  /** Base64, set on an `image` item together with its type. */
  data?: string;
  mimeType?: string;
};

export type ToolResult = {
  content: ToolContent[];
  isError?: boolean | undefined;
};

/**
 * What a read tool hands back to `policy.runRead`: the answer for the agent,
 * and separately the metadata for the journal. Keeping them apart is what makes
 * "reads are journalled without content" (DESIGN §9) a property of the types
 * rather than of everyone's care — `detail` cannot hold a message.
 */
export type ReadOutcome = {
  result: ToolResult;
  detail: ReadDetail;
};

/**
 * Everything this build can do. Nothing is advertised that the router will then
 * refuse — a tool an agent can see is a tool it can call.
 */
export function registerTools(): ToolInfo[] {
  return [
    ...accountTools,
    ...dialogTools,
    ...messageTools,
    ...mediaTools,
    ...waitTools,
    ...contactsTools,
    ...folderTools,
    ...muteTools,
  ];
}

export async function handleToolCall(
  name: string,
  args: any,
  account: AccountStatus,
  policy: TelegramPolicy,
  media?: MediaAccess,
): Promise<ToolResult> {
  // Route to appropriate handler based on tool name prefix
  if (name === 'messages_getMedia' || name === 'messages_sendFile') {
    return guarded(() => handleMediaTools(name, args, policy, media));
  } else if (name.startsWith('messages_')) {
    return guarded(() => handleMessageTools(name, args, policy));
  } else if (name.startsWith('telegram_')) {
    return handleAccountTools(name, args, account);
  } else if (name.startsWith('dialogs_')) {
    return guarded(() => handleDialogTools(name, args, policy));
  } else if (name.startsWith('contacts_')) {
    return guarded(() => handleContactsTools(name, args, policy));
  } else if (name.startsWith('folders_')) {
    return guarded(() => handleFolderTools(name, args, policy));
  } else if (name.startsWith('chats_')) {
    return guarded(() => handleMuteTools(name, args, policy));
  } else if (name === 'wait_for_reply') {
    return guarded(() => handleWaitTools(name, args, policy));
  }

  throw new Error(`Unknown tool: ${name}`);
}

/**
 * A call that policy refused, or that Telegram failed, reaches the agent as a
 * tool error rather than a transport error — it is an outcome of the call, not
 * a protocol fault. The journal entry was already written by the policy layer,
 * and `describeError` is what keeps a credential-shaped token out of the text.
 */
async function guarded(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (error) {
    return { content: [{ type: 'text', text: describeError(error) }], isError: true };
  }
}
