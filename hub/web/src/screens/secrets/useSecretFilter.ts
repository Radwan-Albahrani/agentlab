import { useSearchParams } from 'react-router';
import { isKind, type SecretFilter } from '../../lib/secretFilter';

/** The Secrets screen's search and filters, kept in the URL query. */
function read(params: URLSearchParams): SecretFilter {
  const effect = params.get('effect');
  return {
    q: params.get('q') ?? '',
    kind: isKind(effect) ? effect : 'all',
    usedBy: params.get('usedBy') ?? '',
  };
}

export function useSecretFilter(): [SecretFilter, (change: Partial<SecretFilter>) => void] {
  const [params, setParams] = useSearchParams();
  const update = (change: Partial<SecretFilter>) => {
    // reads the address bar, not the last render's params, so a change made before the next render isn't lost
    const next = { ...read(new URLSearchParams(window.location.search)), ...change };
    const query: Record<string, string> = {};
    if (next.q) query.q = next.q;
    if (next.kind !== 'all') query.effect = next.kind;
    if (next.usedBy) query.usedBy = next.usedBy;
    setParams(query, { replace: true });
  };
  return [read(params), update];
}
