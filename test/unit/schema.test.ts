import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { configTemplate, loadConfig, SCHEMA_URL } from '../../src/config/load.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('itsaplan-schema-');
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const SCHEMA_FILE = fileURLToPath(new URL('../../schema/itsaplan-acp.schema.json', import.meta.url));

describe('config schema', () => {
  it('ships a valid JSON Schema describing the config', async () => {
    const schema = JSON.parse(await fs.readFile(SCHEMA_FILE, 'utf8')) as Record<string, unknown>;
    expect(schema['type']).toBe('object');
    const properties = schema['properties'] as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining(['$schema', 'stateDir', 'logLevel', 'instances']),
    );
    const instances = properties['instances'] as { items?: { $ref?: string } };
    expect(instances.items?.$ref).toBe('#/definitions/instance');
    const definitions = schema['definitions'] as Record<string, Record<string, unknown>>;
    for (const key of [
      'apiKeys',
      'intake',
      'agent',
      'workspace',
      'execution',
      'permissions',
      'reporting',
    ]) {
      expect(definitions[key], key).toBeDefined();
    }
    const required = schema['required'] as string[];
    expect(required).toContain('instances');
  });

  it('init template carries $schema and loads end-to-end after interpolation', async () => {
    const template = configTemplate();
    const parsed = JSON.parse(template) as Record<string, unknown>;
    expect(parsed['$schema']).toBe(SCHEMA_URL);
    expect(String(template).indexOf('"$schema"')).toBeLessThan(String(template).indexOf('"stateDir"'));

    const dir = await tempDir();
    const configPath = path.join(dir, 'itsaplan-acp.json');
    await fs.writeFile(configPath, template, 'utf8');

    const config = await loadConfig(configPath, {
      cwd: dir,
      env: { ITSAPLAN_API_KEY: 'sk-chat', ITSAPLAN_QUEUE_KEY: 'sk-queue' },
      home: dir,
    });
    expect(config.instances).toHaveLength(1);
    expect(config.instances[0]!.name).toBe('work');
    expect(config.instances[0]!.agents[0]!.apiKeys.queue).toBe('sk-queue');
    expect(config.instances[0]!.agents[0]!.apiKeys.chat).toBe('sk-chat');
    expect(config.instances[0]!.workspace.branchTemplate).toBe('itsaplan/{identifier}');
  });
});
