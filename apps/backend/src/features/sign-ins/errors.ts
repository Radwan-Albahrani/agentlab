import { Data } from 'effect';

// A sign-in the agent does not have (the hub asked for a flow or connector that is not there).
export class NoSuchSignIn extends Data.TaggedError('NoSuchSignIn')<{ name: string }> {}
