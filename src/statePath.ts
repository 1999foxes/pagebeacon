import * as os from 'node:os';
import * as path from 'node:path';
import { STATE_DIR_NAME, STATE_FILE_NAME } from './protocol';

/** Directory where the extension writes and the MCP server reads shared state. */
export function stateDir(): string {
  return process.env.PAGEBEACON_HOME || path.join(os.homedir(), STATE_DIR_NAME);
}

export function stateFilePath(): string {
  return path.join(stateDir(), STATE_FILE_NAME);
}
