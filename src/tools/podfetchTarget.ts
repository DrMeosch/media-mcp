import { ServiceError } from '../core/errors.ts';
import { PodfetchAdapter } from '../services/podfetch.ts';
import type { ServiceAdapter } from '../services/types.ts';
import { resolveInstance } from './resolveInstance.ts';

/** The PodFetch a call means. Its tools take no `service`: there is only the one kind. */
export function podfetchOf(adapters: readonly ServiceAdapter[], instance: string | undefined): PodfetchAdapter {
    const adapter = resolveInstance(adapters, 'podfetch', instance);
    if (!(adapter instanceof PodfetchAdapter)) throw new ServiceError('NotFound', adapter.id, `${adapter.id} has no podcasts`);
    return adapter;
}
