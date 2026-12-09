// The agent's T3 as the Accounts app reaches it: @agentlab/t3's client, CLI and auth on the app's paths and shell,
// made per call so a test that moves T3 (its endpoint, its shell) is followed.
import { join } from 'node:path';
import { client, endedBy, inAgent, T3Unreachable } from '@agentlab/t3';
import * as auth from '@agentlab/t3/auth';
import { parse } from '@agentlab/t3/db/limits';
import { readSettings } from '../../features/models/index.ts';
import type { Ctx, T3Access } from './ctx.ts';

// `of` returns the Ctx the access is part of.
export function t3Access(of: () => Pick<Ctx, 'env' | 'paths' | 'sh'>): T3Access {
  const exec: Parameters<typeof inAgent>[0]['exec'] = (argv, opts) => of().sh.exec(argv, opts);
  const userdata = () => join(of().paths.t3Home, 'userdata');
  const modelSettings = () => {
    const { paths } = of();
    return readSettings({ models: paths.modelSettings, agent: paths.settings });
  };
  return {
    client: () => {
      const { env, paths } = of();
      return client({
        home: paths.t3Home,
        userdata: userdata(),
        db: paths.t3Db,
        workspace: env.workspace,
        mcp: env.t3Mcp,
        exec,
        state: paths.state,
        modelSettings,
        url: env.t3Url,
        supervisor: env.supervisorConf,
      });
    },
    cli: () => {
      const { env, paths } = of();
      return inAgent({ home: paths.t3Home, workspace: env.workspace, exec });
    },
    userdata,
    auth,
    limit: parse,
    endedBy,
    unreachable: (why) => T3Unreachable.of(why),
    modelSettings,
  };
}
