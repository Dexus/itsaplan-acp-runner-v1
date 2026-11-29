import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import { childEnvironment, spawnAcpAgent } from '../../src/acp/spawn.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

describe('childEnvironment', () => {
  it('passes only the allowlisted parent variables plus LC_*', () => {
    const env = childEnvironment(
      {
        PATH: '/bin',
        HOME: '/home/op',
        USER: 'op',
        LOGNAME: 'op',
        SHELL: '/bin/zsh',
        TERM: 'xterm',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        TZ: 'UTC',
        TMPDIR: '/tmp',
        AWS_SECRET_ACCESS_KEY: 'planted-aws-key',
        OPENAI_API_KEY: 'planted-openai-key',
        ITSAPLAN_ORCA_BINARY: '/opt/orca',
      },
      { MY_AGENT_TOKEN: 'agent-token' },
    );
    expect(env).toEqual({
      PATH: '/bin',
      HOME: '/home/op',
      USER: 'op',
      LOGNAME: 'op',
      SHELL: '/bin/zsh',
      TERM: 'xterm',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      TZ: 'UTC',
      TMPDIR: '/tmp',
      MY_AGENT_TOKEN: 'agent-token',
    });
  });
});

describe('spawnAcpAgent environment allowlist', () => {
  it('hides planted parent secrets from the child and passes the agent env', async () => {
    const dir = await makeTempDir('itsaplan-spawn-');
    const envFile = path.join(dir, 'child-env.json');
    const previous = process.env['ITSAPLAN_TEST_PLANTED_SECRET'];
    process.env['ITSAPLAN_TEST_PLANTED_SECRET'] = 'planted-secret-value-42';

    try {
      const agent = await spawnAcpAgent({
        command: process.execPath,
        args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.env))', envFile],
        cwd: dir,
        env: { MY_AGENT_TOKEN: 'agent-env-token', ITSAPLAN_TASK_VAR: 'task-value' },
      });
      const exit = await agent.exit;
      expect(exit.code).toBe(0);

      const childEnv = JSON.parse(await fs.readFile(envFile, 'utf8')) as Record<string, string>;
      // The operator's planted secret never reaches the child.
      expect(childEnv).not.toHaveProperty('ITSAPLAN_TEST_PLANTED_SECRET');
      // The variables an agent needs are present.
      expect(childEnv['PATH']).toBe(process.env['PATH']);
      expect(childEnv['HOME']).toBe(process.env['HOME']);
      // The agent's own env config and task variables are passed in full.
      expect(childEnv['MY_AGENT_TOKEN']).toBe('agent-env-token');
      expect(childEnv['ITSAPLAN_TASK_VAR']).toBe('task-value');
    } finally {
      if (previous === undefined) delete process.env['ITSAPLAN_TEST_PLANTED_SECRET'];
      else process.env['ITSAPLAN_TEST_PLANTED_SECRET'] = previous;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
