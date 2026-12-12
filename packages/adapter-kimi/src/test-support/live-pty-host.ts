import { stripVTControlCharacters } from 'node:util';
import type { AgentHost, TerminalAutomationOperation, TerminalSpec } from '@vibefield/puppeteer-core';
import { spawn, type IPty } from 'node-pty';
import { delay, inheritedProcessEnvironment, waitFor } from './live-harness.js';

interface PtyRecord {
  readonly terminal: IPty;
  output: string;
  exited: boolean;
  readonly exit: Promise<void>;
}

/** Real PTY host with Kimi's native trust and prompt-readiness gates. */
export class KimiLivePtyHost implements AgentHost {
  readonly launches: TerminalSpec[] = [];
  private readonly records = new Map<string, PtyRecord>();

  async spawnTerminal(spec: TerminalSpec): Promise<{ runtimeSessionId: string }> {
    this.launches.push(spec);
    const terminal = spawn(spec.command, spec.args, {
      name: 'xterm-256color',
      cols: spec.cols ?? 120,
      rows: spec.rows ?? 40,
      cwd: spec.cwd,
      env: { ...inheritedProcessEnvironment(), TERM: 'xterm-256color', ...spec.env },
    });
    const runtimeSessionId = `kimi-live-terminal-${terminal.pid}`;
    let resolveExit: () => void = () => undefined;
    const exit = new Promise<void>((resolve) => (resolveExit = resolve));
    const record: PtyRecord = { terminal, output: '', exited: false, exit };
    this.records.set(runtimeSessionId, record);
    terminal.onData((data) => {
      record.output = `${record.output}${data}`.slice(-131_072);
    });
    terminal.onExit(() => {
      record.exited = true;
      resolveExit();
    });
    const trustPrompt = () =>
      record.output.includes('Trust this project?') || record.output.includes('Trust this folder?');
    await waitFor(
      () => record.exited || trustPrompt() || record.output.includes('Welcome to Kimi Code!'),
      'Kimi native startup gate',
      15_000,
    );
    if (record.exited) throw new Error(`Kimi TUI exited during startup:\n${record.output}`);
    if (trustPrompt() && !record.output.includes('Welcome to Kimi Code!')) {
      // This is the test user's explicit security decision. The adapter does
      // not auto-trust workspaces; production users make it in the native TUI.
      terminal.write('\r');
    }
    await waitFor(
      () => record.exited || record.output.includes('Welcome to Kimi Code!'),
      'Kimi native prompt readiness',
      15_000,
    );
    if (record.exited) throw new Error(`Kimi TUI exited before prompt readiness:\n${record.output}`);
    return { runtimeSessionId };
  }

  async automateTerminal(runtimeSessionId: string, operation: TerminalAutomationOperation) {
    const record = this.records.get(runtimeSessionId);
    if (!record || record.exited) return { accepted: false as const, reason: 'terminal is not running' };
    if (operation.kind === 'interrupt') record.terminal.write('\x03');
    else if (operation.kind === 'text') record.terminal.write(operation.text);
    else record.terminal.write(`\x1b[200~${operation.text}\x1b[201~${operation.submit ? '\r' : ''}`);
    return { accepted: true as const };
  }

  output(runtimeSessionId: string): string {
    return stripVTControlCharacters(this.records.get(runtimeSessionId)?.output ?? '');
  }

  async disposeTerminal(runtimeSessionId: string): Promise<void> {
    const record = this.records.get(runtimeSessionId);
    if (!record) return;
    if (!record.exited) record.terminal.kill();
    await Promise.race([record.exit, delay(2_000)]);
    this.records.delete(runtimeSessionId);
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.records.keys()].map((runtimeSessionId) => this.disposeTerminal(runtimeSessionId)));
  }
}
