// An owner's storage name: their email as a slug (sara@example.com -> sara-example-com). The web app and agentctl
// name a person's disk the same way.
export function person(email: string): string {
  return email
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
