/**
 * The word that opens one run's app-server.
 *
 * Whoever reaches a run's app-server can use the run's tools under its name and start a turn in its conversation, and
 * any program of the same user can reach it. So Codex is told to ask for a word (`--ws-auth capability-token`), and
 * every connection of ours brings it. Codex's command line, which any program can read, shows the digest alone. The
 * word stays in this process: it is in no environment, file, log or error, and printing this object does not show it.
 */

import { createHash, randomBytes } from 'node:crypto';

export class AppServerToken {
  readonly #word = randomBytes(32).toString('base64url');

  /** SHA-256 of the word, in hex. Offered as the word it opens nothing. */
  readonly digest = createHash('sha256').update(this.#word).digest('hex');

  /** The value of one upgrade request's `Authorization` header. */
  bearer(): string {
    return `Bearer ${this.#word}`;
  }
}
