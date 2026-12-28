import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { History, lastAnswer, lastModel, maskSecrets } from './history.js';

/**
 * Started by an AI coding tool when a prompt is given and when its work is done. `verctrl init` copies the built file
 * into .verctrl/history of the project. It must never get in the way: it prints nothing the tool could take for an
 * instruction, always succeeds, and writes its own errors to .verctrl/history/errors.log.
 */
type Payload = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const modelOf = (v: unknown): string | undefined =>
  str(v) ?? (v && typeof v === 'object' ? (str((v as Payload).id) ?? str((v as Payload).name)) : undefined);

const NAMES: Record<string, string> = {
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
};

/** Cursor and Copilot also start the hooks of Claude Code, with a message of their own. */
function caller(agent: string, p: Payload): string {
  if (p.cursor_version !== undefined) return 'cursor';
  if (agent === 'claude' && p.timestamp !== undefined && p.permission_mode === undefined) return 'copilot';
  return agent;
}

export function handle(h: History, startedAs: string, p: Payload): void {
  const agent = caller(startedAs, p);
  const tool = NAMES[agent] ?? agent;
  const event = str(p.hook_event_name) ?? str(p.hookEventName) ?? '';
  const session = `${agent}:${str(p.session_id) ?? str(p.conversation_id) ?? str(p.conversationId) ?? str(p.sessionId) ?? 'one'}`;
  const model = () =>
    modelOf(p.model) ?? str(p.modelName) ?? lastModel(p.transcript_path) ?? lastModel(p.transcriptPath);
  const begin = (prompt: string) => {
    const m = modelOf(p.model) ?? str(p.modelName);
    // What Claude Code tells itself when a background job ends is not a prompt of yours.
    const human = !/^\s*<(task-notification|system-reminder)\b/.test(prompt);
    h.begin({ tool, session, prompt, human, ...(m ? { model: m } : {}) });
  };
  // Antigravity does not hand over its answer, it writes it to a file, perhaps a moment after it says it is done.
  const written = (since: string | undefined): string | undefined => {
    if (agent !== 'antigravity' || !since || !str(p.transcriptPath)) return undefined;
    for (let i = 0; ; i++) {
      const said = lastAnswer(p.transcriptPath, since);
      if (said || i === 8) return said;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  };
  const end = () => {
    const m = model();
    const said = str(p.last_assistant_message) ?? str(p.prompt_response) ?? written(h.isOpen(session)?.at);
    if (h.end(session, { ...(m ? { model: m } : {}), ...(said ? { said } : {}) })) h.tidy();
  };
  if (['UserPromptSubmit', 'BeforeAgent', 'beforeSubmitPrompt'].includes(event)) begin(str(p.prompt) ?? '');
  else if (event === 'PreInvocation') {
    // Antigravity has no event for a prompt: this one comes before every call of the model.
    const prompt = str(p.lastUserInput) ?? '';
    const open = h.isOpen(session);
    if (!open || (prompt && maskSecrets(prompt) !== open.prompt)) begin(prompt);
  } else if (
    ['Stop', 'StopFailure', 'Interrupt', 'SessionEnd', 'AfterAgent', 'stop', 'sessionEnd'].includes(event)
  )
    end();
}

function main() {
  const agent = process.argv[2] ?? '';
  const h = new History(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
  try {
    if (h.exists) handle(h, agent, JSON.parse(readFileSync(0, 'utf8')) as Payload);
  } catch (e) {
    h.complain(e);
  }
  // These read the output as JSON; the others would show it to the model.
  if (['gemini', 'antigravity', 'cursor'].includes(agent)) process.stdout.write('{}');
}
if (/recorder\.m?js$/.test(process.argv[1] ?? '')) main();
