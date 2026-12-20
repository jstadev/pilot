// Codex tool calls wait longer than the confirm question (safety.js ASK_MS), so a tool that asks the user is not cut off.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openBridge, TOOL_TIMEOUT_MS } from '../src/providers/bridge.js';
import { AppServer } from '../src/providers/app-server.js';

