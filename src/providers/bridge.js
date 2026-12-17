import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { connectTools } from '../mcp-server.js';
import { ASK_MS } from '../safety.js';

// A tool call can wait ASK_MS for the user's answer in the safety pill, then act and read the page.
export const TOOL_TIMEOUT_MS = ASK_MS + 75000;

const script = fileURLToPath(new URL('../mcp-server.js', import.meta.url));

// The pipe lives with the warm thread. Pass its address via the child environment,
// never the command line. The enclosing Unix directory is private from creation.
export async function openBridge(options) {
  const dir = process.platform === 'win32' ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-'));
  const pipe = dir ? path.join(dir, 'pc.sock') : `\\\\.\\pipe\\pilot-${randomUUID()}`;
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    const transport = new StdioServerTransport(socket, socket, { maxBufferSize: 131072 });
    socket.once('close', () => transport.close());
    connectTools(transport, options).catch(() => socket.destroy());
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    server.close();
    if (dir) fs.rmdirSync(dir);
  };
  try {
    server.listen(pipe);
    await once(server, 'listening');
    if (dir) fs.chmodSync(pipe, 0o600);
    return {
      close, pipe,
      pc: {
        command: process.execPath, args: [script, '--bridge'], required: true, default_tools_approval_mode: 'approve',
        env_vars: ['PILOT_MCP_PIPE'], env: { ELECTRON_RUN_AS_NODE: '1' }, tool_timeout_sec: TOOL_TIMEOUT_MS / 1000,
      },
    };
  } catch (e) {
    close();
    throw e;
  }
}
