// A complete verCtrl http-runtime agent ("tools: returned"), with no model: it reads its prompt,
// asks verCtrl to run track_parcel, then answers. Replace the decision logic with your own agent.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const careful = /never promise/i.test(readFileSync('prompts/system.md', 'utf8'));
const port = Number(process.env.PORT ?? 3000);

createServer(async (req, res) => {
  if (req.url === '/healthz') return res.end('ok');
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages } = JSON.parse(body); // { episode_id, messages, tools, tool_endpoint }
  const last = messages.at(-1);
  res.setHeader('content-type', 'application/json');
  if (last.role === 'user') {
    const id = last.content.match(/\b[A-Z]{2}\d{6}\b/)?.[0];
    if (!id)
      return res.end(
        JSON.stringify({ messages: [{ role: 'assistant', content: 'What is your tracking id?' }] }),
      );
    return res.end(
      JSON.stringify({ messages: [], tool_calls: [{ id: 't1', name: 'track_parcel', arguments: { id } }] }),
    );
  }
  const status = JSON.parse(last.content); // the tool result verCtrl posted back
  const text = careful
    ? `Your parcel is ${status.state}. It usually arrives in 1 to 3 days.`
    : `Your parcel is ${status.state}. It will arrive on Friday, guaranteed.`;
  res.end(JSON.stringify({ messages: [{ role: 'assistant', content: text }] }));
}).listen(port, '127.0.0.1');
