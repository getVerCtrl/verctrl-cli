import type { LlmRequest } from '../types.js';

/** What verCtrl asks a model for itself, as opposed to the app under test. */
const OWN_ROLES = new Set([
  'judge',
  'counterparty',
  'generated_twin',
  'made_up_customers',
  'goal',
  'rule_compile',
  'twin_synthesis',
]);
export const isOwnRole = (req: Pick<LlmRequest, 'purpose'>) => !!req.purpose && OWN_ROLES.has(req.purpose);

/** Tokens a model may spend on thinking before a short answer. */
const ROOM_TO_THINK = 8000;

/**
 * The output limit to send. verCtrl's own questions have short answers and small limits, but most models now think
 * first and that counts too: with 200 tokens they never got to the answer. A limit costs nothing until it is used.
 */
export const outputLimit = (req: Pick<LlmRequest, 'purpose' | 'max_tokens'>) =>
  req.max_tokens && isOwnRole(req) ? req.max_tokens + ROOM_TO_THINK : req.max_tokens;
