import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { commits } from './commits.js';
import { type Change, type FileChange, maskSecrets } from './history.js';

/**
 * What AI tools did in this project before the history began, from the sessions they keep on this machine. They note
 * most of their edits, not all (a file changed by a shell command can be missing), so these changes list files and
 * the git commits made meanwhile, and are shown as imported.
 */
interface Row {
  type?: string;
  timestamp?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  origin?: { kind?: string };
  message?: { model?: string; content?: unknown };
  toolUseResult?: unknown;
}
type Hunk = { lines?: string[] };
type Turn = Change & { until: number };
const answer = (text: string) => maskSecrets(text.trim()).slice(0, 4000);

const idOf = (...parts: string[]) => createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 40);

function typed(r: Row): string | null {
  if (r.type !== 'user' || r.isMeta || r.isSidechain || r.isCompactSummary) return null;
  if (r.origin?.kind && r.origin.kind !== 'human') return null;
  const c = r.message?.content;
  const text =
    typeof c === 'string'
      ? c
      : Array.isArray(c) && !c.some((b) => b?.type === 'tool_result')
        ? c
            .filter((b) => b?.type === 'text')
            .map((b) => b.text as string)
            .join('\n')
        : '';
  const command = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(text)?.[1];
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    // Commands that only change the tool's own settings led to no work.
    return args ? `${command} ${args}` : null;
  }
  if (
    !text.trim() ||
    /^\s*(<(local-command|task-notification|system-reminder|bash-)|\[Request interrupted)/.test(text)
  )
    return null;
  return text;
}

const count = (hunks: Hunk[] | undefined, sign: string) =>
  (hunks ?? []).reduce((n, h) => n + (h.lines ?? []).filter((l) => l.startsWith(sign)).length, 0);

async function claude(root: string, before: number): Promise<Turn[]> {
  const home = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const dir = join(home, 'projects', root.replace(/[^A-Za-z0-9]/g, '-'));
  if (!existsSync(dir)) return [];
  const out = new Map<string, Turn>();
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
    let turn: Turn | null = null;
    const files = new Map<string, FileChange>();
    const finish = () => {
      if (turn) {
        turn.files = [...files.values()];
        // A session that was resumed is written again in a new file.
        if (!out.has(turn.id)) out.set(turn.id, turn);
      }
      turn = null;
      files.clear();
    };
    const add = (path: string, status: 'A' | 'M', hunks: Hunk[] | undefined, whole?: string) => {
      const rel = isAbsolute(path) ? relative(root, path) : path;
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
      const had = files.get(rel);
      files.set(rel, {
        path: rel,
        status: had?.status ?? status,
        added: (had?.added ?? 0) + (hunks?.length ? count(hunks, '+') : whole ? whole.split('\n').length : 0),
        removed: (had?.removed ?? 0) + count(hunks, '-'),
      });
    };
    for await (const line of createInterface({
      input: createReadStream(join(dir, f)),
      crlfDelay: Number.POSITIVE_INFINITY,
    })) {
      let r: Row;
      try {
        r = JSON.parse(line) as Row;
      } catch {
        continue;
      }
      const t = Date.parse(r.timestamp ?? '');
      if (!Number.isFinite(t)) continue;
      const prompt = typed(r);
      if (prompt) {
        finish();
        if (t >= before) break;
        turn = {
          id: idOf('claude', r.timestamp as string, prompt),
          kind: 'imported',
          tool: 'Claude Code',
          session: `claude:${f.replace('.jsonl', '')}`,
          started: r.timestamp as string,
          at: r.timestamp as string,
          prompt: maskSecrets(prompt),
          files: [],
          until: t,
        };
        continue;
      }
      if (!turn) continue;
      const now: Turn = turn;
      if (t > now.until) {
        now.until = t;
        now.at = r.timestamp as string;
      }
      const model = r.type === 'assistant' && !r.isSidechain ? r.message?.model : undefined;
      if (model && !model.startsWith('<')) {
        now.model = model;
        // The last thing it said is its answer; what came before were notes along the way.
        const c = r.message?.content;
        const text = (Array.isArray(c) ? c : [])
          .filter((b) => b?.type === 'text')
          .map((b) => String(b.text))
          .join('\n');
        if (text.trim()) now.said = answer(text);
      }
      const res = r.toolUseResult as
        | {
            filePath?: string;
            type?: string;
            content?: string;
            structuredPatch?: Hunk[];
            bashEditDiff?: {
              files?: { filePath: string; created?: boolean; hunks?: Hunk[] }[];
              changedFiles?: string[];
            };
          }
        | undefined;
      if (!res || typeof res !== 'object') continue;
      if (res.filePath && res.structuredPatch)
        add(
          res.filePath,
          res.type === 'create' ? 'A' : 'M',
          res.structuredPatch,
          res.type === 'create' ? res.content : '',
        );
      for (const b of res.bashEditDiff?.files ?? []) add(b.filePath, b.created ? 'A' : 'M', b.hunks);
      for (const p of res.bashEditDiff?.changedFiles ?? []) add(p, 'M', undefined);
    }
    finish();
  }
  return [...out.values()];
}

function gemini(root: string, before: number): Turn[] {
  const base = join(homedir(), '.gemini', 'tmp');
  if (!existsSync(base)) return [];
  const project = createHash('sha256').update(root).digest('hex');
  const out: Turn[] = [];
  for (const d of readdirSync(base)) {
    const chats = join(base, d, 'chats');
    if (!existsSync(chats)) continue;
    for (const f of readdirSync(chats).filter((x) => /^session-.*\.json$/.test(x))) {
      let s: {
        projectHash?: string;
        sessionId?: string;
        messages?: {
          type: string;
          timestamp: string;
          content: unknown;
          model?: string;
          toolCalls?: { name?: string; status?: string; args?: { file_path?: string; content?: string } }[];
        }[];
      };
      try {
        s = JSON.parse(readFileSync(join(chats, f), 'utf8'));
      } catch {
        continue;
      }
      if (s.projectHash !== project) continue;
      let turn: Turn | null = null;
      for (const m of s.messages ?? []) {
        const t = Date.parse(m.timestamp);
        const text = Array.isArray(m.content)
          ? m.content.map((p: { text?: string }) => p.text ?? '').join('\n')
          : String(m.content ?? '');
        if (m.type === 'user' && text.trim()) {
          if (t >= before) break;
          turn = {
            id: idOf('gemini', m.timestamp, text),
            kind: 'imported',
            tool: 'Gemini CLI',
            session: `gemini:${s.sessionId}`,
            started: m.timestamp,
            at: m.timestamp,
            prompt: maskSecrets(text),
            files: [],
            until: t,
          };
          out.push(turn);
        } else if (turn) {
          turn.until = Math.max(turn.until, t);
          turn.at = m.timestamp;
          if (m.model) turn.model = m.model;
          if (m.type === 'gemini' && text.trim()) turn.said = answer(text);
          for (const c of m.toolCalls ?? []) {
            const p = c.args?.file_path;
            if (!p || c.status !== 'success' || !/^(write_file|replace|edit)$/.test(c.name ?? '')) continue;
            const rel = isAbsolute(p) ? relative(root, p) : p;
            if (!rel.startsWith('..') && !turn.files.some((x) => x.path === rel))
              turn.files.push({ path: rel, status: 'M', added: null, removed: null });
          }
        }
      }
    }
  }
  return out;
}

/** Antigravity keeps the prompts of all projects in one file, and what each conversation did in another. */
function antigravity(root: string, before: number): Turn[] {
  const base = join(homedir(), '.gemini', 'antigravity-cli');
  const lines = (p: string) =>
    (existsSync(p) ? readFileSync(p, 'utf8').split('\n') : []).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  const said = lines(join(base, 'history.jsonl')).filter(
    (d) =>
      d.workspace === root &&
      d.display?.trim() &&
      d.conversationId &&
      d.type !== 'slash_command' &&
      d.timestamp < before,
  ) as { display: string; timestamp: number; conversationId: string }[];
  const out: Turn[] = [];
  for (const id of new Set(said.map((d) => d.conversationId))) {
    const mine = said
      .filter((d) => d.conversationId === id)
      .map((d): Turn => {
        const at = new Date(d.timestamp).toISOString();
        return {
          id: idOf('antigravity', at, d.display),
          kind: 'imported',
          tool: 'Antigravity',
          session: `antigravity:${id}`,
          started: at,
          at,
          prompt: maskSecrets(d.display),
          files: [],
          until: d.timestamp,
        };
      })
      .sort((a, b) => a.until - b.until);
    const starts = mine.map((t) => t.until);
    for (const s of lines(join(base, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'))) {
      const t = Date.parse(s.created_at);
      const i = starts.findLastIndex((x) => x <= t + 2000);
      const turn = mine[i];
      if (!turn || t >= before) continue;
      if (t > turn.until) {
        turn.until = t;
        turn.at = new Date(t).toISOString();
      }
      if (s.type === 'PLANNER_RESPONSE' && typeof s.content === 'string' && s.content.trim())
        turn.said = answer(s.content);
      for (const c of s.tool_calls ?? []) {
        if (!/^(write_to_file|write_file|edit_file|(multi_)?replace_file_content)$/.test(c.name)) continue;
        // Arguments are kept as JSON inside JSON.
        const p = String(c.args?.TargetFile ?? c.args?.Path ?? '').replace(/^"|"$/g, '');
        const rel = isAbsolute(p) ? relative(root, p) : p;
        if (rel && !rel.startsWith('..') && !turn.files.some((f) => f.path === rel))
          turn.files.push({ path: rel, status: 'M', added: null, removed: null });
      }
    }
    out.push(...mine);
  }
  return out;
}

const MAX_COMMITS = 5000;
/** The files of each commit, by its id. */
function commitFiles(root: string): Map<string, FileChange[]> {
  const r = spawnSync(
    'git',
    [
      '-c',
      'core.quotepath=false',
      'log',
      '--no-merges',
      '-n',
      String(MAX_COMMITS),
      '--relative',
      '--no-renames',
      '--numstat',
      '--format=%x1e%H',
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
  );
  const out = new Map<string, FileChange[]>();
  for (const block of r.status === 0 ? r.stdout.split('\x1e').slice(1) : []) {
    const [sha = '', ...rows] = block.trim().split('\n');
    out.set(
      sha,
      rows.filter(Boolean).map((row) => {
        const [a, d, ...p] = row.split('\t');
        return {
          path: p.join('\t'),
          status: 'M',
          added: a === '-' ? null : Number(a),
          removed: d === '-' ? null : Number(d),
        };
      }),
    );
  }
  return out;
}

/** Imported changes, oldest first. `before`: when the history itself begins. */
export async function pastChanges(root: string, before: number): Promise<Change[]> {
  const turns = [...(await claude(root, before)), ...gemini(root, before), ...antigravity(root, before)].sort(
    (a, b) => Date.parse(a.started as string) - Date.parse(b.started as string),
  );
  const files = commitFiles(root);
  const loose: Change[] = [];
  for (const c of commits(root, ['-n', String(MAX_COMMITS), '--', '.'])) {
    const t = Date.parse(c.at);
    // Git keeps whole seconds.
    const mine = turns.filter((x) => t >= Date.parse(x.started as string) - 999 && t <= x.until + 999);
    // Two tools at the same time: it cannot be known whose commit it is.
    const turn = mine.length === 1 ? mine[0] : undefined;
    if (turn) turn.commits = [...(turn.commits ?? []), c.sha];
    else if (t < before)
      loose.push({
        id: c.sha,
        kind: 'imported',
        at: c.at,
        ...(c.tool ? { tool: c.tool } : {}),
        ...(c.model ? { model: c.model } : {}),
        by: c.author,
        title: maskSecrets(c.title),
        files: files.get(c.sha) ?? [],
        commits: [c.sha],
      });
  }
  // What a commit holds is known exactly; a session file can miss some of it.
  // A commit often holds the work of several prompts: files an earlier one already named are marked.
  const waiting = new Set<string>();
  for (const x of [...turns, ...loose].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const held = (x.commits ?? []).flatMap((sha) => files.get(sha) ?? []);
    if (x.prompt) {
      const own = x.files.map((f) => f.path);
      for (const f of held)
        if (!x.files.some((g) => g.path === f.path))
          x.files.push(waiting.has(f.path) ? { ...f, again: true } : f);
      for (const p of own) waiting.add(p);
    } else x.files = x.files.map((f) => (waiting.has(f.path) ? { ...f, again: true } : f));
    for (const f of held) waiting.delete(f.path);
  }
  // Git lists the newest first; commits of the same second must keep their order.
  return [...turns.map(({ until: _until, ...c }) => c), ...loose.reverse()].sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at),
  );
}
