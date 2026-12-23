import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyToClipboard } from './clipboard';

interface Env {
  writeText?: (text: string) => Promise<void>;
  secure?: boolean;
  execResult?: boolean | 'throw';
}

/** Minimal browser globals (the test runner has no DOM), restored after each test. */
function fakeBrowser(t: TestContext, { writeText, secure = true, execResult = true }: Env) {
  const log = { commands: [] as string[], selection: null as [number, number] | null, removed: 0, refocused: 0 };
  const textarea = {
    value: '',
    readOnly: false,
    style: {} as Record<string, string>,
    focus: () => {},
    select: () => {},
    setSelectionRange: (a: number, b: number) => {
      log.selection = [a, b];
    },
    remove: () => {
      log.removed += 1;
    },
  };
  const globals = {
    navigator: writeText ? { clipboard: { writeText } } : {},
    window: { isSecureContext: secure },
    document: {
      body: { appendChild: () => {} },
      activeElement: { focus: () => (log.refocused += 1) },
      createElement: () => textarea,
      execCommand: (command: string) => {
        log.commands.push(command);
        if (execResult === 'throw') throw new Error('blocked');
        return execResult;
      },
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete (globalThis as Record<string, unknown>)[name];
    });
  }
  return { log, textarea };
}

test('uses the async Clipboard API in a secure context', async (t) => {
  const written: string[] = [];
  const { log } = fakeBrowser(t, { writeText: async (text) => void written.push(text) });
  assert.equal(await copyToClipboard('EV-ABC123'), true);
  assert.deepEqual(written, ['EV-ABC123']);
  assert.deepEqual(log.commands, []);
});

test('falls back to execCommand when the Clipboard API is missing', async (t) => {
  const { log, textarea } = fakeBrowser(t, {});
  assert.equal(await copyToClipboard('TKT-DEMO-BYR'), true);
  assert.deepEqual(log.commands, ['copy']);
  assert.equal(textarea.value, 'TKT-DEMO-BYR');
  assert.equal(textarea.readOnly, true);
  assert.equal(textarea.style.fontSize, '16px');
  assert.deepEqual(log.selection, [0, 'TKT-DEMO-BYR'.length]);
  assert.equal(log.removed, 1);
  assert.equal(log.refocused, 1);
});

test('skips writeText outside a secure context', async (t) => {
  let called = false;
  const { log } = fakeBrowser(t, { secure: false, writeText: async () => void (called = true) });
  assert.equal(await copyToClipboard('x'), true);
  assert.equal(called, false);
  assert.deepEqual(log.commands, ['copy']);
});

test('falls back when writeText rejects', async (t) => {
  const { log } = fakeBrowser(t, { writeText: () => Promise.reject(new Error('NotAllowedError')) });
  assert.equal(await copyToClipboard('x'), true);
  assert.deepEqual(log.commands, ['copy']);
});

test('reports failure when execCommand refuses or throws', async (t) => {
  for (const execResult of [false, 'throw'] as const) {
    await t.test(String(execResult), async (t2) => {
      const { log } = fakeBrowser(t2, { execResult });
      assert.equal(await copyToClipboard('x'), false);
      assert.equal(log.removed, 1);
    });
  }
});
