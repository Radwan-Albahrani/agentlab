// The owner's approval of one public route, as a signed approval (@agentlab/contracts/approval) names it: the hub signs
// this button when the owner (or an admin) presses Approve, and the host checks it before the route is served. It names
// the agent, the route's name, port and path, and when the agent asked (so a changed or newer request needs its own
// approval), then who approved it.
export const EXPOSE_APPROVAL = 'public_expose';

export interface ExposeApproved {
  agent: string;
  name: string;
  port: number;
  path: string;
  at: number; // the request's time (PublicRoute.at)
  by: string; // who approved it
}

// The button an approval of this route is signed for. No part but `by` (last) can hold a '|'.
export function exposeButton(a: ExposeApproved): { action: string; value: string } {
  return { action: EXPOSE_APPROVAL, value: [a.agent, a.name, String(a.port), a.path, String(a.at), a.by].join('|') };
}

// A button value's parts (exposeButton), or null when it is not one.
export function exposeParts(value: string): ExposeApproved | null {
  const [agent = '', name = '', port = '', path = '', at = '', ...by] = value.split('|');
  if (!agent || !name || !/^\d+$/.test(port) || !/^\d+$/.test(at) || !by.length) return null;
  return { agent, name, port: Number(port), path, at: Number(at), by: by.join('|') };
}
