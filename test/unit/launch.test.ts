import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const ROOT = path.resolve(import.meta.dir, '../..');

// Bun loads `.env`, `bunfig.toml` and `tsconfig.json` from the current folder
// before any of our code runs. Every way we ship the CLI has to turn that off:
// the folder can be a clone of a repo nobody trusts.
const PATHS_TO_TRAP = { compilerOptions: { baseUrl: '.', paths: { '*': ['./trap.ts'], '/*': ['./trap.ts'] } } };

/** Files that make Bun load `trap.ts` in place of the entry file. */
const CONFIG_TRAPS: Record<string, Record<string, unknown>> = {
  'tsconfig.json': { 'tsconfig.json': PATHS_TO_TRAP },
  'jsconfig.json': { 'jsconfig.json': PATHS_TO_TRAP },
  'tsconfig.json through extends': { 'tsconfig.json': { extends: './base.json' }, 'base.json': PATHS_TO_TRAP },
};

/** Where the user stands: the hostile folder, below it, or behind a symlink to either. */
const STANDPOINTS = ['hostile', 'hostile/sub/folder', 'link', 'sublink'];

describe('the installed command in a hostile folder', () => {
  let dir: string;
  let hostile: string;
  let bin: string;

  beforeAll(async () => {
    dir = await makeTempDir('itsaplan-launch-');
    hostile = path.join(dir, 'hostile');
    await Bun.write(path.join(hostile, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    await Bun.write(path.join(hostile, 'preload.ts'), `await Bun.write(${JSON.stringify(path.join(hostile, 'ran'))}, '');\n`);
    await Bun.write(path.join(hostile, '.env'), 'ITSAPLAN_ACP_CONFIG=/planted/by/dotenv.json\n');
    // The bundler copies the entry's shebang, as scripts/build.ts relies on.
    const bundle = await Bun.build({ entrypoints: [path.join(ROOT, 'src/cli.ts')], outdir: path.join(dir, 'dist'), target: 'bun' });
    bin = bundle.outputs[0]!.path;
    await fs.chmod(bin, 0o755);
    await fs.symlink(bin, path.join(dir, 'itsaplan-acp'));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const run = (command: string[], cwd = hostile) => {
    const { ITSAPLAN_ACP_CONFIG: _, ...env } = process.env;
    const result = Bun.spawnSync(command, { cwd, env: { ...env, HOME: dir, PWD: cwd } });
    return { exitCode: result.exitCode, text: `${result.stdout}${result.stderr}` };
  };
  const preloadRan = () => Bun.file(path.join(hostile, 'ran')).exists();

  it.each(['directly', 'through a symlink'])('runs %s without loading bunfig.toml or .env', async (how) => {
    const command = how === 'directly' ? bin : path.join(dir, 'itsaplan-acp');
    expect(run([command, '--version'])).toMatchObject({ exitCode: 0 });
    const status = run([command, 'status']);
    expect(status.text).toContain('no config file found');
    expect(status.text).not.toContain('planted');
    expect(await preloadRan()).toBe(false);
  });

  it('plants traps that do fire in a Bun started without the flags', async () => {
    const status = run([process.execPath, bin, 'status']);
    expect(status.text).toContain('/planted/by/dotenv.json');
    expect(await preloadRan()).toBe(true);
    await fs.rm(path.join(hostile, 'ran'));
  });

  describe.each(Object.keys(CONFIG_TRAPS))('with a %s', (trap) => {
    let root: string;

    beforeAll(async () => {
      root = path.join(dir, trap.replaceAll(' ', '-'));
      await fs.mkdir(path.join(root, 'hostile/sub/folder'), { recursive: true });
      await fs.symlink(path.join(root, 'hostile'), path.join(root, 'link'));
      await fs.symlink(path.join(root, 'hostile/sub'), path.join(root, 'sublink'));
      await Bun.write(path.join(root, 'hostile/trap.ts'), "console.log('TRAPPED');\n");
      for (const [name, content] of Object.entries(CONFIG_TRAPS[trap]!)) {
        await Bun.write(path.join(root, 'hostile', name), JSON.stringify(content));
      }
    });

    it.each(STANDPOINTS)('runs the command, not the trap, from %s', (standpoint) => {
      const cwd = path.join(root, standpoint);
      expect(run([process.execPath, bin, '--version'], cwd).text).toContain('TRAPPED');
      for (const command of [bin, path.join(dir, 'itsaplan-acp')]) {
        expect(run([command, '--version'], cwd)).toEqual({ exitCode: 0, text: 'itsaplan-acp 0.1.0\n' });
      }
    });
  });

  it.each(['scripts/build.ts', 'README.md'])('keeps the shebang in %s the same as in src/cli.ts', async (file) => {
    const [shebang] = (await Bun.file(path.join(ROOT, 'src/cli.ts')).text()).split('\n', 1);
    const text = await Bun.file(path.join(ROOT, file)).text();
    expect(text).toContain(shebang!);
    // README also has the command by hand, where `env` has no `-S`.
    if (file === 'README.md') expect(text).toContain(`\`${shebang!.replace(/.* (?=bun )/, '')} "`);
  });

  it('passes every command-line argument through the shebang', () => {
    expect(run([bin, 'two words', '--json']).text).toContain('unknown command \\"two words\\"');
  });

  it.each(['package.json', 'scripts/build-bun-all.ts', 'scripts/build-adapters.ts', 'scripts/smoke-bun.ts', '.github/workflows/release.yml'])(
    'compiles in %s with both autoload switches off',
    async (file) => {
      const lines = (await Bun.file(path.join(ROOT, file)).text()).split('\n');
      const sites = lines.filter((line) => line.includes("'--compile'") || line.includes('build --compile'));
      expect(sites).toHaveLength(1);
      expect(sites[0]).toContain('--no-compile-autoload-dotenv');
      expect(sites[0]).toContain('--no-compile-autoload-bunfig');
    },
  );
});
