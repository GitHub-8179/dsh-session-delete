/**
 * dsh-my-features — private DSH toolkit.
 *
 * Feature-based layout:
 *   lib/session-delete/  — permanent session deletion (core + webServer route)
 *   lib/gateway/         — local OpenAI/Anthropic-compatible API gateway
 *   lib/shared/          — HTTP helpers shared by both features
 *   lib/client.js        — browser client (ModuleLoader entry, kept single-file)
 */

import { registerGateway } from './gateway/host.js';
import { registerSessionDelete, DELETE_PATH } from './session-delete/host.js';

export { DELETE_PATH };
export { resolveDshHome, normalizeSessionId, stripSessionFromRegistry, deleteSessionData, findScheduleReferences } from './session-delete/core.js';

/** Plain defaults keep the plugin loadable in a bare Node test context.
 *  The DSH Host reads `Config` to validate and project the row config; when
 *  the schema validator is not available the defaults are used directly. */
const configDefaults = Object.freeze({
  deleteEnabled: true,
  gatewayEnabled: true,
  gatewayHost: '127.0.0.1',
  gatewayPort: 18726,
  gatewayProvider: '',
  gatewayModel: '',
  lanEnabled: false,
  lanHost: '0.0.0.0',
  lanPort: 0,
});

/** Config schema. Lazily imports the schema validator so the module remains
 *  loadable in a bare Node test context where @deepseek-ai/schemastery is not
 *  installed. The DSH Host resolves the import from the profile's node_modules. */
let _configSchema;
try {
  const z = await import('@deepseek-ai/schemastery').then(m => m.default ?? m.z ?? m);
  _configSchema = z.object({
    deleteEnabled: z.boolean().loose().default(true),
    gatewayEnabled: z.boolean().loose().default(true),
    gatewayHost: z.string().loose().default('127.0.0.1'),
    gatewayPort: z.number().loose().default(18726),
    gatewayProvider: z.string().loose().default(''),
    gatewayModel: z.string().loose().default(''),
    lanEnabled: z.boolean().loose().default(false),
    lanHost: z.string().loose().default('0.0.0.0'),
    lanPort: z.number().loose().default(0),
  }).loose();
} catch {
  // Bare Node test context: use plain defaults as the config object.
  _configSchema = configDefaults;
}
export const Config = _configSchema;

export const name = 'dsh-my-features';
export const inject = ['webServer', 'llm'];

export function apply(ctx, config = {}) {
  const settings = { ...configDefaults, ...config };
  const logger = ctx.logger ?? console;
  registerGateway(ctx, { settings, logger, configDefaults });
  registerSessionDelete(ctx, { settings, logger });
}
