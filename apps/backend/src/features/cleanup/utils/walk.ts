// What a folder walk lists (walk.service.ts).
export interface Entry {
  name: string;
  path: string;
  dir: boolean; // a real folder (a link to one is not)
  link: boolean;
}
