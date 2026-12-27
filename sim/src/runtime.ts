import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EpisodeTurn, Provider } from '@verctrl/core';
import type { LlmClient, LlmMessage, ToolDef } from '@verctrl/llm';
import type { EpisodeWorld, ToolOutcome } from '@verctrl/world';

export interface TurnOutcome {
  turns: EpisodeTurn[];
  /** Set when a tool call could not be answered and generated fallback is off. */
  unverified?: string;
}

export interface AgentEpisode {
  turn(userMessage: string, world: EpisodeWorld): Promise<TurnOutcome>;
  close?(): void;
}

export interface AgentRuntime {
  readonly kind: 'builtin' | 'http';
  newEpisode(episodeId: string, sample: string): AgentEpisode;
  stop(): Promise<void>;
}

export interface BuiltinAgentSpec {
  provider: Provider;
  model: string;
  base_url?: string;
  params: Record<string, unknown>;
  system: string;
  tools: ToolDef[];
  max_tokens?: number;
}

const MAX_TOOL_ROUNDS = 8;

function toolTurns(callId: string, name: string, args: unknown, out: ToolOutcome): EpisodeTurn[] {
  return [
    { role: 'tool_call', tool: { name, call_id: callId, args } },
    {
      role: 'tool_result',
      tool: { name, call_id: callId, result: out.result },
      ...(out.provenance ? { provenance: out.provenance } : {}),
    },
  ];
}

/**
 * anthropic-tools and openai-chat runtimes (SPEC section 10): verCtrl runs the tool loop itself
 * from the snapshot's prompt, tools and model, with tools answered by the world.
 */
export class BuiltinAgent implements AgentRuntime {
  readonly kind = 'builtin' as const;
  constructor(
    private readonly spec: BuiltinAgentSpec,
    private readonly llm: LlmClient,
  ) {}

  newEpisode(_episodeId: string, sample: string): AgentEpisode {
    const history: LlmMessage[] = [];
    const { spec, llm } = this;
    return {
      async turn(userMessage, world) {
        history.push({ role: 'user', content: [{ type: 'text', text: userMessage }] });
        const turns: EpisodeTurn[] = [];
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const res = await llm.complete({
            provider: spec.provider,
            model: spec.model,
            ...(spec.base_url ? { base_url: spec.base_url } : {}),
            system: spec.system,
            messages: history,
            tools: spec.tools,
            params: spec.params,
            max_tokens: spec.max_tokens ?? 16000,
            sample,
            purpose: 'agent',
          });
          history.push({
            role: 'assistant',
            content: [
              ...(res.text ? [{ type: 'text' as const, text: res.text }] : []),
              ...res.tool_calls.map((c) => ({
                type: 'tool_call' as const,
                id: c.id,
                name: c.name,
                args: c.args,
              })),
            ],
            ...(res.raw_content !== undefined
              ? { raw: { provider: spec.provider, content: res.raw_content } }
              : {}),
          });
          // Its reasoning used up the limit: silence, which no rule would call wrong.
          if (!res.text && !res.tool_calls.length && res.stop_reason === 'max_tokens')
            throw new Error(`${spec.model} reached its output limit before it answered`);
          if (res.text) turns.push({ role: 'assistant', content: res.text });
          if (!res.tool_calls.length) return { turns };
          const results: LlmMessage['content'] = [];
          for (const c of res.tool_calls) {
            const out = await world.call(c.name, c.args);
            turns.push(...toolTurns(c.id, c.name, c.args, out));
            if ('unverified' in out) return { turns, unverified: `${c.name}: ${out.error}` };
            results.push({
              type: 'tool_result',
              id: c.id,
              name: c.name,
              result: out.result,
              ...(out.error ? { is_error: true } : {}),
            });
          }
          history.push({ role: 'user', content: results });
        }
        turns.push({ role: 'assistant', content: '' });
        return { turns };
      },
    };
  }

  async stop() {}
}

export interface HttpAgentSpec {
  start: string;
  turn_url: string;
  health_url?: string;
  tools: 'proxy' | 'returned';
  cwd: string;
  port: number;
  tool_defs: ToolDef[];
  env?: Record<string, string>;
  startup_timeout_ms?: number;
}

interface OpenAiishMessage {
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string | null;
  tool_calls?: { id: string; name: string; arguments: unknown }[];
  tool_call_id?: string;
  name?: string;
}

/**
 * The http runtime (SPEC section 10): verCtrl starts the agent's own server and POSTs turns to it.
 * `returned`: the agent answers with tool_calls and verCtrl posts results back. `proxy`: the agent
 * calls POST {tool_endpoint}/{tool} itself during the turn.
 */
export class HttpAgent implements AgentRuntime {
  readonly kind = 'http' as const;
  private proc: ChildProcess | null = null;
  private toolServer: Server | null = null;
  private toolEndpoint = '';
  private readonly worlds = new Map<
    string,
    { world: EpisodeWorld; turns: EpisodeTurn[]; unverified?: string }
  >();
  private calls = 0;

  constructor(private readonly spec: HttpAgentSpec) {}

  private url(u: string) {
    return u.replaceAll('$PORT', String(this.spec.port));
  }

  async start(): Promise<void> {
    try {
      await this.launch();
    } catch (e) {
      await this.stop();
      throw e;
    }
  }

  private async launch(): Promise<void> {
    if (this.spec.tools === 'proxy') await this.startToolServer();
    const cmd = this.spec.start.replaceAll('$PORT', String(this.spec.port));
    this.proc = spawn(cmd, {
      cwd: this.spec.cwd,
      shell: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...this.spec.env,
        PORT: String(this.spec.port),
        VERCTRL_TOOL_ENDPOINT: this.toolEndpoint,
      },
    });
    let log = '';
    const keep = (d: Buffer) => {
      log = (log + d.toString()).slice(-4000);
    };
    this.proc.stdout?.on('data', keep);
    this.proc.stderr?.on('data', keep);
    const health = this.url(this.spec.health_url ?? this.spec.turn_url);
    const deadline = Date.now() + (this.spec.startup_timeout_ms ?? 30000);
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null)
        throw new Error(`agent server exited (${this.proc.exitCode}):\n${log}`);
      try {
        const r = await fetch(health, {
          method: this.spec.health_url ? 'GET' : 'OPTIONS',
          signal: AbortSignal.timeout(1000),
        });
        if (r.status < 500) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`agent server did not become healthy at ${health} within the timeout:\n${log}`);
  }

  private async startToolServer() {
    this.toolServer = createServer(async (req, res) => {
      const episode = String(req.headers['x-verctrl-episode'] ?? '');
      const tool = decodeURIComponent((req.url ?? '/').split('/').filter(Boolean).at(-1) ?? '');
      const entry = this.worlds.get(episode);
      let body = '';
      for await (const chunk of req) body += chunk;
      res.setHeader('content-type', 'application/json');
      if (!entry) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: `unknown episode ${episode}; send the x-verctrl-episode header` }));
        return;
      }
      let args: unknown = {};
      try {
        args = body ? JSON.parse(body) : {};
      } catch {
        args = { _raw: body };
      }
      const callId = `proxy_${++this.calls}`;
      const out = await entry.world.call(tool, args);
      entry.turns.push(...toolTurns(callId, tool, args, out));
      if ('unverified' in out) {
        entry.unverified = `${tool}: ${out.error}`;
        res.statusCode = 503;
        res.end(JSON.stringify({ error: 'unverified' }));
        return;
      }
      res.end(JSON.stringify(out.result));
    });
    await new Promise<void>((r) => this.toolServer?.listen(0, '127.0.0.1', r));
    this.toolEndpoint = `http://127.0.0.1:${(this.toolServer.address() as AddressInfo).port}`;
  }

  newEpisode(episodeId: string): AgentEpisode {
    const messages: OpenAiishMessage[] = [];
    const tools = this.spec.tool_defs.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.input_schema,
    }));
    const post = async (body: unknown) => {
      const r = await fetch(this.url(this.spec.turn_url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-verctrl-episode': episodeId },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000),
      });
      if (!r.ok) throw new Error(`agent turn failed: HTTP ${r.status} ${await r.text().catch(() => '')}`);
      return (await r.json()) as {
        messages?: OpenAiishMessage[];
        tool_calls?: { id: string; name: string; arguments: unknown }[];
        done?: boolean;
      };
    };
    return {
      turn: async (userMessage, world) => {
        messages.push({ role: 'user', content: userMessage });
        const entry: { world: EpisodeWorld; turns: EpisodeTurn[]; unverified?: string } = {
          world,
          turns: [],
        };
        this.worlds.set(episodeId, entry);
        try {
          for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
            const reply = await post({
              episode_id: episodeId,
              messages,
              tools,
              tool_endpoint: this.toolEndpoint || null,
            });
            // An answer verCtrl cannot read is not a quiet assistant: rules would pass on nothing.
            const readable =
              Array.isArray(reply.tool_calls) ||
              reply.done === true ||
              (Array.isArray(reply.messages) &&
                (!reply.messages.length || reply.messages.some((m) => m?.role && 'content' in m)));
            if (!readable)
              throw new Error(
                `the agent server's answer has no messages: expected {"messages": [{"role": "assistant", "content": "…"}]}, got ${JSON.stringify(reply).slice(0, 200)}`,
              );
            for (const m of reply.messages ?? []) {
              messages.push(m);
              if (m.role === 'assistant' && m.content)
                entry.turns.push({ role: 'assistant', content: m.content });
            }
            if (entry.unverified) return { turns: entry.turns, unverified: entry.unverified };
            const calls = this.spec.tools === 'returned' ? (reply.tool_calls ?? []) : [];
            if (!calls.length) return { turns: entry.turns };
            messages.push({ role: 'assistant', content: null, tool_calls: calls });
            for (const c of calls) {
              const args = typeof c.arguments === 'string' ? safeJson(c.arguments) : c.arguments;
              const out = await world.call(c.name, args);
              entry.turns.push(...toolTurns(c.id, c.name, args, out));
              if ('unverified' in out) return { turns: entry.turns, unverified: `${c.name}: ${out.error}` };
              messages.push({
                role: 'tool',
                tool_call_id: c.id,
                name: c.name,
                content: JSON.stringify(out.result),
              });
            }
          }
          return { turns: entry.turns };
        } finally {
          this.worlds.delete(episodeId);
        }
      },
    };
  }

  async stop() {
    if (this.proc?.pid && process.platform === 'win32') {
      // The shell's child is the server: end the whole tree.
      spawnSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else if (this.proc?.pid) {
      try {
        process.kill(-this.proc.pid, 'SIGTERM');
      } catch {
        this.proc.kill('SIGTERM');
      }
    }
    this.proc = null;
    this.toolServer?.closeAllConnections();
    await new Promise<void>((r) => (this.toolServer ? this.toolServer.close(() => r()) : r()));
    this.toolServer = null;
  }
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return { _raw: s };
  }
}
