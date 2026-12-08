import { keysFor } from '../../../../../apps/web/src/shared/api/live';

describe('what a changed screen refetches', () => {
  it("a Docket topic refetches Docket's pages, and the inbox refetches the inbox, Needs you and the menu", () => {
    expect(keysFor('docket:issue')).toEqual([['docket']]);
    expect(keysFor('docket')).toEqual([['docket']]);
    expect(keysFor('docket:inbox')).toEqual([['docket', 'inbox'], ['overview'], ['nav']]);
  });

  it("a companion's page refetches its own queries, and Home its tiles", () => {
    expect(keysFor('companion:scout')).toContainEqual(['companion-tasks', 'scout']);
    expect(keysFor('overview')).toContainEqual(['agents']);
  });
});
