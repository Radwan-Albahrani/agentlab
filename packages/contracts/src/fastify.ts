// Serving a contract's call with Fastify: the input is validated before the handler runs (400 otherwise) and the
// output after (a handler that breaks the contract is a 500, never a wrong answer).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { CallError, Failure, type Call, type Output } from './rpc.ts';

export function useContracts(app: FastifyInstance): void {
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler((error: unknown, _req, reply) => {
    if (error instanceof CallError) {
      const offer = error.offer ? { offer: error.offer } : {};
      return reply.code(error.status || 502).send({ error: error.message, ...offer });
    }
    const fastifyError = error as { statusCode?: number; validation?: unknown; message?: string };
    if (fastifyError.validation) return reply.code(400).send({ error: fastifyError.message ?? 'bad request' });
    const status = fastifyError.statusCode ?? 500;
    return reply.code(status).send({ error: status < 500 ? (fastifyError.message ?? 'refused') : 'internal error' });
  });
}

export type Handler<C extends Call> = (
  input: z.output<C['input']>,
  req: FastifyRequest,
  reply: FastifyReply,
) => Promise<Output<C> | z.input<C['output']>>;

export function serve<C extends Call>(app: FastifyInstance, spec: C, handler: Handler<C>): void {
  const where = spec.method === 'GET' ? 'querystring' : 'body';
  app.withTypeProvider<ZodTypeProvider>().route({
    method: spec.method,
    url: spec.path,
    schema: { [where]: spec.input, response: { 200: spec.output, '4xx': Failure, '5xx': Failure } },
    handler: async (req, reply) => {
      const input: unknown = spec.method === 'GET' ? req.query : req.body;
      return handler(input as z.output<C['input']>, req, reply);
    },
  });
}

// A refusal a handler throws: its status and message reach the caller as a Failure.
export function refuse(status: number, message: string, offer?: Record<string, unknown>): CallError {
  return new CallError(status, message, '', offer);
}
