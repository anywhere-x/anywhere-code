import { delimiter, isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
/** The official Python runner declares its validated provider interpreter for Node fixtures. */
export function fixturePython(): { executable: string; env: NodeJS.ProcessEnv } {
  const executable = process.env.ANYWHERE_SDK_TEST_PYTHON;
  if (!executable || !isAbsolute(executable)) throw new Error('ANYWHERE_SDK_TEST_PYTHON must be an absolute interpreter path declared by the official Python test runner');
  if (!existsSync(executable)) throw new Error('The officially declared SDK test interpreter is unavailable');
  const paths: unknown = JSON.parse(process.env.ANYWHERE_SDK_TEST_PYTHONPATH || 'null');
  if (!Array.isArray(paths) || !paths.every(value => typeof value === 'string' && isAbsolute(value))) {
    throw new Error('Run product integration tests through the Engine python_runtime.py --run entry');
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('PYTHON') || key.startsWith('ANYWHERE_') || (key.startsWith('ANYWHERE') && !['ANYWHERE_PG_DSN', 'ANYWHERE_REDIS_URL'].includes(key)) || key === 'VIRTUAL_ENV') delete env[key];
  env.PYTHONNOUSERSITE = '1'; env.PYTHONDONTWRITEBYTECODE = '1';
  env.PYTHONPATH = paths.join(delimiter);
  return { executable, env };
}
