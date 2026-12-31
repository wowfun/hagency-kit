import { existsSync } from 'node:fs';
import type { InstanceContext } from '../instance/index.js';
import type { ReadStorage, Storage } from './session.js';
import { Transport } from './transport.js';

import { ConnectorError } from '../contracts/errors.js';
import { DatabaseSession } from './database.js';
export function initializeInstance(session: Storage, config: Pick<InstanceContext, 'instanceId'>): void {
  const store = session as DatabaseSession;
  const existing = store.meta('instanceId');
  if (existing && existing !== config.instanceId)
    throw new ConnectorError('INSTANCE_MISMATCH', 'Selected database belongs to another instance');
  store.db.transaction(() => {
    store.setMeta('instanceId', config.instanceId);
    store.setMeta('hgcn_schema', '1');
  })();
}
export function openInstance(config: InstanceContext, readonly: true): ReadStorage;
export function openInstance(config: InstanceContext, readonly?: false): Storage;
export function openInstance(config: InstanceContext, readonly = false): Storage {
  const path = config.paths.database;
  if (!existsSync(path))
    throw new ConnectorError('NOT_INITIALIZED', 'Selected database does not exist; run hgcn setup explicitly');
  const reader = new DatabaseSession(path, { readonly: true });
  try {
    const version = reader.db.pragma('user_version', { simple: true }) as number;
    if (version !== 4)
      throw new ConnectorError('UNSUPPORTED_SCHEMA', `Unsupported database schema version ${version}`);
    if (reader.meta('instanceId') !== config.instanceId)
      throw new ConnectorError('INSTANCE_MISMATCH', 'Configuration and database instance IDs differ');
    if (reader.meta('hgcn_schema') !== '1')
      throw new ConnectorError('NOT_INITIALIZED', 'Database instance metadata is not initialized');
    if (readonly) return reader;
  } catch (error) {
    reader.close();
    throw error;
  }
  reader.close();
  const store = new DatabaseSession(path);
  store.transport = new Transport(config.paths.transport);
  return store;
}
