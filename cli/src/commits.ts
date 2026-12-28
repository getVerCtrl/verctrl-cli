import { spawnSync } from 'node:child_process';

/** A commit of the project's own git, and the AI tool and model it says it was made with. */
export interface Commit {
  sha: string;
  at: string;
  author: string;
  email: string;
  title: string;
  tool?: string;
  model?: string;
}

/**
 * How AI tools sign their commits: as the author, or as a co-author. Lovable, Cursor, Claude Code and Base44 document
 * theirs; the others are matched by name and shown with their git author when they are not recognised.
 */
const SIGNERS: [RegExp, string][] = [
  [/lovable|gpt-engineer-app\[bot\]/i, 'Lovable'],
  [/\bbolt[\w-]*\[bot\]|bolt\.new|stackblitz/i, 'Bolt'],
  [/\bv0[\w-]*\[bot\]|@v0\.(dev|app)|^v0\b/i, 'v0'],
  [/replit/i, 'Replit'],
  [/base44/i, 'Base44'],
  [/cursoragent|cursor\[bot\]|@cursor\.com/i, 'Cursor'],
  [/^claude\b|@anthropic\.com|claude\[bot\]/i, 'Claude Code'],
  [/copilot/i, 'GitHub Copilot'],
  [/\bcodex\b|@openai\.com/i, 'Codex'],
  [/google-labs-jules/i, 'Jules'],
  [/gemini/i, 'Gemini CLI'],
  [/antigravity/i, 'Antigravity'],
  [/devin-ai/i, 'Devin'],
  [/windsurf|codeium/i, 'Windsurf'],
];
export function signer(people: string[]): { tool?: string; model?: string } {
  for (const p of people)
    for (const [re, tool] of SIGNERS)
      if (re.test(p)) {
        const name = p.replace(/<[^>]*>/, '').trim();
        // Claude Code signs with its model: "Claude Opus 5.6".
        const model = tool === 'Claude Code' && /\d/.test(name) ? name.replace(/\s*\(.*\)$/, '') : undefined;
        return { tool, ...(model ? { model } : {}) };
      }
  return {};
}

const FORMAT = [
  '%H',
  '%cI',
  '%an',
  '%ae',
  '%s',
  '%(trailers:key=Co-authored-by,valueonly,separator=%x1d)',
  '%(trailers:key=Replit-Commit-Author,valueonly)',
].join('%x1f');
export function commits(root: string, range: string[]): Commit[] {
  const r = spawnSync('git', ['log', '--no-merges', `--format=${FORMAT}%x1e`, ...range], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0) return [];
  return r.stdout
    .split('\x1e')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((row) => {
      const [sha = '', at = '', author = '', email = '', title = '', co = '', replit = ''] =
        row.split('\x1f');
      const people = [
        `${author} <${email}>`,
        ...co.split('\x1d').map((x) => x.trim()),
        replit.trim() ? 'Replit' : '',
      ];
      return { sha, at, author, email, title, ...signer(people.filter(Boolean)) };
    });
}
