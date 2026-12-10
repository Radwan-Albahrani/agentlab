// Running a program in the agent: its exit code and what it printed.
export const SUPERVISOR = ['supervisorctl', '-c', '/etc/agent-supervisord.conf'];

export interface Ran {
  code: number;
  stdout: string;
}
// The promise form, for the parts of the agent that are not on Effect yet.
export type Exec = (cmd: readonly string[]) => Promise<Ran>;
