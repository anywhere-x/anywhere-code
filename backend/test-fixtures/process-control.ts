import { type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

/** Same inherited IPC contract used by the desktop; no wrapper process/signals. */
export async function stopNodeBackend(child: ChildProcess | undefined): Promise<number | null> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return child?.exitCode ?? null;
  const exited = once(child, 'close');
  await new Promise<void>((resolve, reject) => {
    child.send({ type: 'anywhere:shutdown' }, error => error ? reject(error) : resolve());
  });
  const [code] = await exited;
  return code;
}
