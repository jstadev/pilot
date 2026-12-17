// Codex speaks stdio. Keep the handlers in Pilot so both agents use the same
// live desk, cursor, browser tabs and user-input checks.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function connectTools(transport, options) {
  const [{ McpServer }, { toolDefinitions }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/mcp.js'), import('./tools.js'),
  ]);
  const server = new McpServer({ name: 'pc', version: '1.0.0' });
  for (const { name, description, inputSchema, handler, _meta } of toolDefinitions(options)) {
    server.registerTool(name, { description, inputSchema, _meta }, handler);
  }
  await server.connect(transport);
  return server;
}

async function main() {
  const pipe = process.env.PILOT_MCP_PIPE;
  if (process.argv[2] === '--bridge') {
    if (!pipe) throw new Error('Missing Pilot pipe.');
    const socket = net.connect(pipe);
    socket.on('error', () => { process.exitCode = 1; });
    socket.on('close', () => process.stdin.destroy());
    process.stdin.pipe(socket).pipe(process.stdout);
    return;
  }
  // Standalone stdio clients can supply their own runtime.
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { platform } = await import('./platform/index.js');
  const runtime = process.env.PILOT_RUNTIME || fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-mcp-'));
  if (!path.isAbsolute(runtime)) throw new Error('Invalid Pilot runtime.');
  if (!process.env.PILOT_RUNTIME) process.once('exit', () => fs.rmdirSync(runtime));
  const desk = platform({ runtime });
  desk.on('error', () => console.error('Pilot desktop unavailable.'));
  await desk.start();
  process.stdin.once('end', () => desk.close());
  await connectTools(new StdioServerTransport(), { desk, agentName: 'ChatGPT' });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error('Pilot could not start the tool server.'); process.exitCode = 1; });
}
