// turn.steer and stopping mid-approval, over the app-server protocol with the fake model.
//
// - A message sent while a turn runs joins that turn: it rides in right after the next tool
//   results, the turn keeps going, and the host hears `event.steer_applied`.
// - A turn stopped while an approval is open never tells the model the user declined: every call
//   left in the batch is recorded as not run, and the model is not asked again.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

type Msg = Record<string, unknown> & { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { code: number; message: string } };

class Client {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly messages: Msg[] = [];
  private seq = 0;
  private readonly waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];

  constructor() {
    const rl = createInterface({ input: this.output });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const m = JSON.parse(line) as Msg;
      this.messages.push(m);
      for (const w of [...this.waiters]) {
        if (w.pred(m)) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
    });
  }

  waitFor(pred: (m: Msg) => boolean, timeoutMs = 20_000): Promise<Msg> {
    const seen = this.messages.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; saw ${this.messages.map((m) => m.method ?? `resp:${m.id}`).join(', ')}`)), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolvePromise(m);
        },
      });
    });
  }

  async call(method: string, params?: Record<string, unknown>): Promise<Msg> {
    this.seq += 1;
    const id = this.seq;
    this.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return this.waitFor((m) => m.id === id && !m.method);
  }
}

let home: string;
let project: string;
const savedEnv: Record<string, string | undefined> = {};

function setEnv(k: string, v: string): void {
  savedEnv[k] = process.env[k];
  process.env[k] = v;
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'autocode-steer-'));
  project = join(home, 'project');
  cpSync(resolve('test/e2e/fixtures/project'), project, { recursive: true });
  const configDir = join(home, '.autocode');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(home, 'data'), { recursive: true });
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      firstRunCompletedAt: '2026-01-01T00:00:00.000Z',
      autoVerify: false,
      review: 'off',
      autoMode: { reviewer: false },
      autoUpdate: false,
      reflectAfterSession: false,
      webTools: { enabled: false },
      defaultProvider: 'xai',
      defaultModel: 'grok-code-fast-1',
    }),
  );
  const script = join(home, 'fake.json');
  writeFileSync(
    script,
    JSON.stringify({
      delayMs: 0,
      turns: [
        // Turn 1: one edit that needs approval, then an answer after the steer.
        { tools: [{ name: 'write_file', input: { path: 'NOTES.md', content: 'first\n' } }] },
        { text: 'Done, and I saw your note.' },
        // Turn 2: three edits in one reply; the turn is stopped at the first approval.
        {
          tools: [
            { name: 'write_file', input: { path: 'a.css', content: 'a\n' } },
            { name: 'write_file', input: { path: 'b.js', content: 'b\n' } },
            { name: 'write_file', input: { path: 'c.svg', content: 'c\n' } },
          ],
        },
        // Never reached: a stopped turn asks the model nothing more.
        { text: 'This must not be asked for.' },
      ],
    }),
  );
  setEnv('AUTOCODE_CONFIG_DIR', configDir);
  setEnv('AUTOCODE_DATA_DIR', join(home, 'data'));
  setEnv('AUTOCODE_FAKE_LLM', script);
  setEnv('AUTOCODE_TRUST_ALL', '1');
  setEnv('AUTOCODE_NO_INDEX', '1');
  setEnv('AUTOCODE_NO_CHECK_STAGES', '1');
  setEnv('AUTOCODE_REVIEW', 'off');
  setEnv('AUTOCODE_AUTO_JUDGE', 'off');
  setEnv('AUTOCODE_E2E', '1');
  setEnv('NO_UPDATE_NOTIFIER', '1');
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* windows file locks */
  }
});

describe('turn.steer and stopping mid-approval', () => {
  it('joins a steer to the running turn, and a stop declines nothing', async () => {
    const { AppServer } = await import('../../src/server/AppServer.js');
    const { STEER_PREFIX } = await import('../../src/agent/AgentLoop.js');
    const client = new Client();
    const server = new AppServer({ input: client.input, output: client.output });
    const exit = server.run();
    await client.waitFor((m) => m.method === 'server.ready');

    const init = await client.call('initialize', { presentationVersion: 1 });
    expect((init.result?.['capabilities'] as Record<string, unknown>)['steerVersion']).toBe(1);
    const created = await client.call('session.new', { projectRoot: project, mode: 'default', provider: 'xai', model: 'grok-code-fast-1' });
    const sessionId = String(created.result?.['sessionId']);
    const conversation = () => readFileSync(join(home, 'data', 'sessions', sessionId, 'conversation.json'), 'utf8');

    // No turn running: a steer is refused, and the host sends it as a turn of its own.
    const idle = await client.call('turn.steer', { text: 'nothing is running' });
    expect(idle.result?.['accepted']).toBe(false);

    // Turn 1: the edit waits for approval; the steer arrives meanwhile and does not stop the turn.
    await client.call('turn.submit', { text: 'write the notes' });
    const approval = await client.waitFor((m) => m.method === 'request.approval');
    const steered = await client.call('turn.steer', { text: 'Also mention the README.' });
    expect(steered.result?.['accepted']).toBe(true);
    await client.call('respond', { requestId: approval.params?.['requestId'], decision: 'accept' });
    await client.waitFor((m) => m.method === 'turn.completed' && m.params?.['turnId'] === 'turn_1');
    const applied = await client.waitFor((m) => m.method === 'event.steer_applied');
    expect(applied.params?.['text']).toBe('Also mention the README.');
    expect(client.messages.some((m) => m.method === 'turn.cancelled')).toBe(false);
    // The model read the steer right after the edit's result, in the same turn.
    expect(conversation()).toContain(`${STEER_PREFIX}\\nAlso mention the README.`);
    expect(conversation()).toContain('Done, and I saw your note.');

    // Turn 2: three edits in one reply; stopped while the first waits for approval.
    await client.call('turn.submit', { text: 'build the assets' });
    await client.waitFor((m) => m.method === 'request.approval' && m.params?.['requestId'] !== approval.params?.['requestId']);
    await client.call('turn.cancel');
    await client.waitFor((m) => m.method === 'turn.cancelled' || (m.method === 'turn.completed' && m.params?.['turnId'] === 'turn_2'));
    const text = conversation();
    expect(text).not.toContain('User declined this tool call');
    expect(text.split('Not run: the user stopped the turn.').length - 1).toBe(3);
    expect(text).not.toContain('This must not be asked for.');
    // Only the first edit ever asked.
    expect(client.messages.filter((m) => m.method === 'request.approval')).toHaveLength(2);

    await client.call('shutdown');
    expect(await exit).toBe(0);
  }, 60_000);
});
