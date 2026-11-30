import { BIN_NAME, VERSION } from '../version.js';
import type { CommandDefinition } from './context.js';
import { branchCommandDefinition } from './branch.js';
import { cancelCommandDefinition } from './cancel.js';
import { doctorCommandDefinition } from './doctor.js';
import { execCommandDefinition } from './exec.js';
import { gcCommandDefinition } from './gc.js';
import { initCommandDefinition } from './init.js';
import { logsCommandDefinition } from './logs.js';
import { runCommandDefinition } from './run.js';
import { runsCommandDefinition } from './runs.js';
import { statusCommandDefinition } from './status.js';

export type {
  CommandContext,
  CommandDefinition,
  CommandResult,
  TextWriter,
} from './context.js';
export { requireConfig, requireInstance, requireLedger } from './context.js';

export const commandRegistry: CommandDefinition[] = [
  initCommandDefinition,
  doctorCommandDefinition,
  runCommandDefinition,
  execCommandDefinition,
  branchCommandDefinition,
  statusCommandDefinition,
  runsCommandDefinition,
  logsCommandDefinition,
  cancelCommandDefinition,
  gcCommandDefinition,
];

export function findCommand(name: string): CommandDefinition | undefined {
  return commandRegistry.find((command) => command.name === name);
}

const GLOBAL_OPTIONS: Array<[string, string]> = [
  ['--config <path>', 'config file (also ITSAPLAN_ACP_CONFIG)'],
  ['--json', 'emit { ok, result } / { ok, error } JSON on stdout'],
  ['--help, -h', 'show help'],
  ['--version', 'show the version'],
];

export function generalHelp(): string {
  const nameWidth = Math.max(...commandRegistry.map((command) => command.name.length));
  const lines = [
    `${BIN_NAME} ${VERSION}`,
    'Run coding agents over ACP against It\'s a Plan issues, with reusable branches and worktrees.',
    '',
    `Usage: ${BIN_NAME} <command> [options]`,
    '',
    'Commands:',
    ...commandRegistry.map((command) => `  ${command.name.padEnd(nameWidth)}  ${command.summary}`),
    '',
    'Global options:',
    ...GLOBAL_OPTIONS.map(([flag, description]) => `  ${flag.padEnd(18)}  ${description}`),
    '',
    `Run \`${BIN_NAME} <command> --help\` for command details.`,
  ];
  return lines.join('\n');
}

export function commandHelp(command: CommandDefinition): string {
  const lines = [
    `${BIN_NAME} ${command.name}`,
    command.summary,
    '',
    `Usage: ${command.usage}`,
  ];
  if (command.details && command.details.length > 0) {
    lines.push('', 'Details:');
    lines.push(...command.details.map((detail) => `  ${detail}`));
  }
  lines.push('', 'Global options:');
  lines.push(...GLOBAL_OPTIONS.map(([flag, description]) => `  ${flag.padEnd(18)}  ${description}`));
  return lines.join('\n');
}
