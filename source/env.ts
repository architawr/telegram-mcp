import process from 'node:process';
import {
    configPathFromEnvironment,
    loadConfig,
    readProtectedSecretFile,
    requireProtectedDirectory,
    requireProtectedRegularFile,
} from './config.js';

// Everything the runtime needs comes from the installation-local config.json;
// nothing about the account is compiled in or inherited from the agent host.
const CONFIG = loadConfig(configPathFromEnvironment());

const API_ID_RAW = readProtectedSecretFile(CONFIG.secrets.apiIdFile, 'secrets.apiIdFile');
const API_ID = /^\d+$/.test(API_ID_RAW) ? Number(API_ID_RAW) : Number.NaN;
const API_HASH = readProtectedSecretFile(CONFIG.secrets.apiHashFile, 'secrets.apiHashFile');
const SESSION_PATH = requireProtectedRegularFile(CONFIG.sessionPath, 'sessionPath');
const STATE_PATH = requireProtectedDirectory(CONFIG.statePath, 'statePath');
const OWNER_ID = CONFIG.ownerId;
const LIMITS = CONFIG.limits;
// The owner-maintained half of the stop list; the policy layer unites it with
// the durable suppressed_recipients table. No tool can extend either half.
const STOP_LIST = CONFIG.stopList;

// The SOCKS transport stays an environment-only escape hatch and is deliberately
// absent from config.json: launcher.sh unsets these variables so the hardened
// runtime has no network egress besides Telegram.
const SOCKS_HOST = process.env.TELEGRAM_SOCKS_HOST;
const SOCKS_PORT_RAW = process.env.TELEGRAM_SOCKS_PORT;
const SOCKS_PORT = SOCKS_PORT_RAW && /^\d+$/.test(SOCKS_PORT_RAW) ? Number(SOCKS_PORT_RAW) : undefined;

if (!Number.isSafeInteger(API_ID) || API_ID <= 0 || !/^[0-9a-f]{32}$/i.test(API_HASH)) {
    throw new Error('Telegram API credential files contain invalid values');
}

if (SOCKS_HOST && (!Number.isInteger(SOCKS_PORT) || SOCKS_PORT! < 1 || SOCKS_PORT! > 65535)) {
    throw new Error('TELEGRAM_SOCKS_PORT is invalid!');
}

export {
    API_HASH,
    API_ID,
    CONFIG,
    LIMITS,
    OWNER_ID,
    SESSION_PATH,
    SOCKS_HOST,
    SOCKS_PORT,
    STATE_PATH,
    STOP_LIST,
};
