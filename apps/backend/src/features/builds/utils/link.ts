import type { Client } from '@agentlab/core';
import type { buildCalls } from '@agentlab/core/builds';
import { Context } from 'effect';

// The agent's end of the Docket link as shared builds use it (the accounts entry fills it from the link).
export class BuildsLink extends Context.Service<
  BuildsLink,
  {
    readonly client: () => Client<typeof buildCalls> | undefined;
    readonly quietMs?: number; // how long a stopped transfer waits for Docket's word
  }
>()('agentlab/builds/BuildsLink') {}
