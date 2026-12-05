// The host agent: root on this machine, outside the containers, seen by admins only.

/** What the hub calls the host agent wherever it names it, and what it is. */
export const HOST_AGENT = 'Host agent';
export const HOST_AGENT_ABOUT = 'Runs on this machine as root, outside the containers, and manages the cluster.';

/** An agent's name as people read it: the host agent by its role. */
export const agentName = (a: { name: string; host?: boolean }) => (a.host ? HOST_AGENT : a.name);
