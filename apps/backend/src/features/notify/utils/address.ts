// Where the `notify` command finds the Accounts app.

// It listens on every address in an agent (loopback reaches it), on one of its own for the host agent.
export const accountsAddress = (bind: string | undefined): string => (bind && bind !== '0.0.0.0' ? bind : '127.0.0.1');
