// The github feature, with the two identities that reach GitHub kept apart: the companion's GitHub App (a JWT from its id
// and key, installation tokens, REST and GraphQL: `App`, `GithubService`) and the agent's own `gh` sign-in (the argv of
// each `gh pr` call and how its answer reads: `pulls`, `viewed`, `checksOf`, `pullState`).
export {
  API,
  App,
  GitHubError,
  timing,
  type CallOptions,
  type GitHub,
  type Installation,
  type Repo,
} from './app.client.ts';
export { GithubSecrets, GithubService } from './service.ts';
export { checksOf, pullState, pulls, records, viewed, type Checks, type PullState } from './utils/gh.ts';
