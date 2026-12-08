// What the CLI tells the person: a few plain progress lines, and one-line results. It never asks anything.
export const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

export const failed = (line: string): void => {
  process.stderr.write(`agentlab-local: ${line}\n`);
  process.exitCode = 1;
};
