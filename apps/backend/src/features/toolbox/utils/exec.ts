// Running a program in the agent: its exit code and what it printed. Every tool of the toolbox runs commands through
// an Exec, so a test can say what they answered.
export const SUPERVISOR = ['supervisorctl', '-c', '/etc/agent-supervisord.conf'];

export interface Ran {
  code: number;
  stdout: string;
}
export type Exec = (cmd: readonly string[]) => Promise<Ran>;

export const exec: Exec = async (cmd) => {
  const proc = Bun.spawn([...cmd], { stdout: 'pipe', stderr: 'inherit', stdin: 'ignore' });
  const stdout = await new Response(proc.stdout).text();
  return { code: await proc.exited, stdout };
};
