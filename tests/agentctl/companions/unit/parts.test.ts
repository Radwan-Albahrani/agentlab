// What the companion template is made of, from the repo itself.
import { expect, test } from 'bun:test';
import * as template from '#agentctl/src/features/companions/utils/template.ts';

test('the template holds the lookup worker the companion starts, which no import reaches', () => {
  expect(template.parts().code).toContain('apps/backend/src/features/channels/utils/lookup-worker.ts');
});
