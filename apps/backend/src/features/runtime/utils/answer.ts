// A T3 failure as its caller hears it: T3 refused (409), timed out (504) or could not be reached (502), in T3's words.
import type { CallError } from '@agentlab/core';
import { refuse } from '@agentlab/platform/rpc/fastify';
import type { T3Refused, T3Unreachable } from '@agentlab/t3';

export function answerOf(error: T3Unreachable | T3Refused): CallError {
  if (error.why.endsWith('t3 timed out')) return refuse(504, 't3 timed out');
  return refuse(error._tag === 'T3Refused' ? 409 : 502, error.why.slice(0, 400));
}
