import { retentionRepository } from './retention.js';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ArchivePost, ArchiveReference } from '../contracts/archives.js';
import { PRODUCT_NAME } from '../contracts/identity.mjs';
import type { Collection, Item, Metrics, RankingObservation } from '../contracts/items.js';
import { rankingObservation } from '../contracts/scoring.js';
import { hash } from '../platform/hash.js';
import type { HostCoordinator } from '../platform/http/contracts.js';
import { nowIso } from '../platform/time.js';
import { importArchiveSnapshot, maintainArchiveSnapshot, validateArchivePost, validateArchiveReservation, type ArchiveImport, type ArchiveMaintenance } from './archive-writes.js';
import * as contentWrites from './content-writes.js';
import { archivesRepository } from './repositories/archives.js';
import { batchesRepository } from './repositories/batches.js';
import { inboxRepository } from './repositories/inbox.js';
import { jobsRepository } from './repositories/jobs.js';
import { maintenanceRepository } from './repositories/maintenance.js';
import { modelsRepository } from './repositories/models.js';
import { projectionsRepository } from './repositories/projections.js';
import { runsRepository } from './repositories/runs.js';
import { selectionRepository } from './repositories/selection.js';
import { sourcesRepository } from './repositories/sources.js';
import { tasksRepository } from './repositories/tasks.js';
import { selectionCandidates } from './selection-candidates.js';
import Database from './sqlite.js';
import { summaryQueue, type SummaryQueueScope } from './summary-queue.js';

export interface ChannelState { source: string; stream: string; channel: string; cursor: string | null; last_success: string | null; last_attempt: string; next_attempt: string; status: string; notes: string }
export class DatabaseSession {
  transport?: HostCoordinator;
  readonly retention: ReturnType<typeof retentionRepository>;
  readonly inbox: ReturnType<typeof inboxRepository>;
  readonly models: ReturnType<typeof modelsRepository>;
  readonly tasks: ReturnType<typeof tasksRepository>;
  readonly runs: ReturnType<typeof runsRepository>;
  readonly batches: ReturnType<typeof batchesRepository>;
  readonly jobs: ReturnType<typeof jobsRepository>;
  readonly sources: ReturnType<typeof sourcesRepository>;
  readonly projections: ReturnType<typeof projectionsRepository>;
  readonly archives: ReturnType<typeof archivesRepository>;
  readonly selection: ReturnType<typeof selectionRepository>;
  readonly maintenance: ReturnType<typeof maintenanceRepository>;
  readonly db: Database;
  private leaseOwner?: string;
  private leaseRenewedAt = 0;
  private readonly statements = new Map<string, import('./sqlite.js').Statement>();
  statement(sql: string): import('./sqlite.js').Statement {
    let statement = this.statements.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement); }
    return statement;
  }
  constructor(readonly path: string, options: { readonly?: boolean } = {}) {
    if (!options.readonly && path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, options);
    this.retention = retentionRepository(this.db, () => this.assertLease());
    this.maintenance = maintenanceRepository(this.db);
    this.selection = selectionRepository(this.db);
    this.archives = archivesRepository(this.db);
    this.projections = projectionsRepository(this.db);
    this.sources = sourcesRepository(this.db);
    this.jobs = jobsRepository(this.db);
    this.inbox = inboxRepository(this.db, item => this.persistItems(item.source, item.stream, item.channel, [item], true));
    this.batches = batchesRepository(this.db);
    this.runs = runsRepository(this.db);
    this.tasks = tasksRepository(this.db);
    this.models = modelsRepository(this.db);
    try { if (!options.readonly) this.initialize(); }
    catch (error) { this.db.close(); throw error; }
  }
  private initialize(): void {
    const path = this.path;
    if (path !== ':memory:') chmodSync(path, 0o600);
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version !== 0 && version !== 4) {
      throw new Error(version < 4 ? 'Unsupported legacy database schema' : 'Database schema is newer than this application');
    }
    if (version === 0) this.db.pragma('auto_vacuum=INCREMENTAL');
    this.db.pragma('journal_mode = WAL'); this.db.pragma('synchronous = NORMAL'); this.db.pragma('foreign_keys = ON'); this.db.pragma('busy_timeout = 5000');
    if (version === 0) {
      const cutoff = '1970-01-01T00:00:00.000Z';
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE items(source TEXT NOT NULL, id TEXT NOT NULL, published_at TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, data TEXT NOT NULL, content_hash TEXT NOT NULL, PRIMARY KEY(source,id));
          CREATE INDEX items_period ON items(source,published_at);
          CREATE INDEX items_first_seen ON items(source,first_seen,id);
          CREATE INDEX items_selection_published ON items(source,julianday(published_at),id);
          CREATE INDEX items_selection_seen ON items(source,julianday(first_seen),id);
          CREATE INDEX items_retention ON items(julianday(first_seen),source,id);
          CREATE TABLE channel_state(source TEXT NOT NULL,stream TEXT NOT NULL,channel TEXT NOT NULL,cursor TEXT,last_success TEXT,last_attempt TEXT NOT NULL,next_attempt TEXT NOT NULL,status TEXT NOT NULL,notes TEXT NOT NULL,PRIMARY KEY(source,stream,channel));
          CREATE TABLE gaps(id INTEGER PRIMARY KEY,source TEXT NOT NULL,stream TEXT NOT NULL,channel TEXT NOT NULL,at TEXT NOT NULL,details TEXT NOT NULL);
          CREATE TABLE agent_calls(id INTEGER PRIMARY KEY,at TEXT NOT NULL,report_key TEXT NOT NULL,model TEXT NOT NULL,status TEXT NOT NULL,usage TEXT);
          CREATE INDEX agent_calls_at ON agent_calls(at);
          CREATE TABLE job_lease(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,expires TEXT NOT NULL);
          CREATE TABLE feed_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE feed_excluded(source TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(source,id));
          CREATE TABLE feed_jobs(source TEXT NOT NULL,id TEXT NOT NULL,cache_key TEXT NOT NULL,data TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_at TEXT NOT NULL DEFAULT '',error TEXT,PRIMARY KEY(source,id));
          CREATE INDEX feed_jobs_queue ON feed_jobs(source,state,next_at);
          CREATE INDEX feed_jobs_pending_order ON feed_jobs(source,json_extract(data,'$.firstSeen'),id,next_at) WHERE state='pending' AND attempts<5;
          CREATE INDEX feed_jobs_cached_order ON feed_jobs(source,json_extract(data,'$.firstSeen'),id) WHERE state='cached';
          CREATE TABLE feed_summaries(source TEXT NOT NULL,id TEXT NOT NULL,cache_key TEXT NOT NULL,accepted TEXT NOT NULL,updated TEXT NOT NULL,PRIMARY KEY(source,id));
          CREATE TABLE feed_cache(key TEXT PRIMARY KEY,copy TEXT NOT NULL);
          CREATE TABLE feed_cache_topics(key TEXT PRIMARY KEY,topics TEXT NOT NULL);
          CREATE TABLE feed_batches(id TEXT PRIMARY KEY,input TEXT NOT NULL,jobs TEXT NOT NULL,workspace TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,error TEXT);
          CREATE TABLE feed_item_paths(source TEXT NOT NULL,id TEXT NOT NULL,day TEXT NOT NULL,number INTEGER NOT NULL CHECK(number>0),PRIMARY KEY(source,id,day),UNIQUE(source,day,number));
          CREATE TABLE feed_rankings(source TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,observed_at TEXT NOT NULL,PRIMARY KEY(source,id));
          CREATE TABLE feed_rank_snapshots(source TEXT NOT NULL,stream TEXT NOT NULL,window TEXT NOT NULL,observed_at TEXT NOT NULL,PRIMARY KEY(source,stream,window));
          CREATE TABLE feed_selection(source TEXT NOT NULL,id TEXT NOT NULL,day TEXT NOT NULL,selected INTEGER NOT NULL CHECK(selected IN (0,1)),score REAL,method TEXT NOT NULL,scored_at TEXT,PRIMARY KEY(source,id));
          CREATE INDEX feed_selection_day ON feed_selection(source,day,selected);
          CREATE TABLE feed_selection_days(source TEXT NOT NULL,day TEXT NOT NULL,policy TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(source,day));
          CREATE TABLE feed_publications(source TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(source,id));
          CREATE TABLE feed_discovery_skips(source TEXT NOT NULL,stream TEXT NOT NULL,url TEXT NOT NULL,reason TEXT NOT NULL,checked_at TEXT NOT NULL DEFAULT '',PRIMARY KEY(source,stream,url));
          CREATE TABLE feed_archives(path TEXT PRIMARY KEY,source TEXT NOT NULL,id TEXT,day TEXT NOT NULL,number INTEGER NOT NULL,item TEXT,en TEXT NOT NULL,zh TEXT NOT NULL);
          CREATE UNIQUE INDEX feed_archives_identity ON feed_archives(source,id) WHERE id IS NOT NULL;
          CREATE TABLE feed_archive_files(path TEXT PRIMARY KEY,body BLOB NOT NULL);
          CREATE TABLE feed_tasks(key TEXT PRIMARY KEY,kind TEXT NOT NULL,input TEXT NOT NULL,output TEXT,workspace TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_at TEXT NOT NULL DEFAULT '',error TEXT,created_at TEXT NOT NULL);
          CREATE TABLE podcast_transcripts(source TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,hash TEXT NOT NULL,url TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(source,id));
          CREATE TABLE feed_relation_pairs(key TEXT PRIMARY KEY,left_path TEXT NOT NULL,right_path TEXT NOT NULL,left_hash TEXT NOT NULL,right_hash TEXT NOT NULL,output TEXT NOT NULL,expires_at TEXT NOT NULL);
          CREATE INDEX feed_relations_active ON feed_relation_pairs(expires_at,key);
          CREATE TABLE feed_planning(source TEXT NOT NULL,id TEXT NOT NULL,due_at TEXT NOT NULL,PRIMARY KEY(source,id));
          CREATE INDEX feed_planning_due ON feed_planning(source,due_at,id);
          CREATE TABLE enrichment_extractions(key TEXT PRIMARY KEY,body_hash TEXT NOT NULL,data TEXT NOT NULL,last_used_at TEXT NOT NULL DEFAULT '');
          CREATE TABLE hgcn_export_intents(root TEXT NOT NULL,path TEXT NOT NULL,source TEXT NOT NULL,id TEXT NOT NULL,prepared_at TEXT NOT NULL DEFAULT '',PRIMARY KEY(root,path));
          CREATE INDEX hgcn_export_items ON hgcn_export_intents(source,id);
          CREATE TABLE hgcn_expired(source TEXT NOT NULL,id TEXT NOT NULL,first_seen TEXT NOT NULL,expired_at TEXT NOT NULL,PRIMARY KEY(source,id));
          CREATE TABLE hgcn_cleanup_files(path TEXT PRIMARY KEY,kind TEXT NOT NULL,owner TEXT NOT NULL);
          CREATE TABLE hgcn_task_items(task TEXT NOT NULL,source TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(task,source,id));
          CREATE TABLE hgcn_task_usage(task TEXT PRIMARY KEY,last_used_at TEXT NOT NULL);
          CREATE TABLE hgcn_subscriptions(source TEXT NOT NULL,id TEXT NOT NULL,subscription TEXT NOT NULL,PRIMARY KEY(source,id,subscription));
          CREATE TABLE hgcn_admissions(source TEXT NOT NULL,id TEXT NOT NULL,accepted_at TEXT,PRIMARY KEY(source,id));
          CREATE TABLE hgcn_attempts(id TEXT PRIMARY KEY,task TEXT NOT NULL,model TEXT NOT NULL,workspace TEXT NOT NULL,input_hash TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL);
          CREATE TABLE hgcn_model_cooldowns(backend TEXT NOT NULL,account TEXT NOT NULL,model TEXT NOT NULL,retry_at TEXT NOT NULL,PRIMARY KEY(backend,account,model));
          CREATE TABLE hgcn_runs(id TEXT PRIMARY KEY,command TEXT NOT NULL,state TEXT NOT NULL,scope TEXT NOT NULL,config_hash TEXT NOT NULL,created_at TEXT NOT NULL,heartbeat TEXT,pid INTEGER,token TEXT NOT NULL,checkpoint TEXT NOT NULL DEFAULT '{}',result TEXT,exit_code INTEGER,cancel INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE hgcn_generations(source TEXT PRIMARY KEY,generation INTEGER NOT NULL);
          CREATE TABLE hgcn_run_tasks(run_id TEXT NOT NULL,source TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(run_id,source,id));
          CREATE TABLE hgcn_inbox(source TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,saved_at TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',PRIMARY KEY(source,id));
          CREATE TABLE hgcn_ingest(seq INTEGER PRIMARY KEY AUTOINCREMENT,source TEXT NOT NULL,id TEXT NOT NULL,UNIQUE(source,id));
          CREATE VIRTUAL TABLE hgcn_search USING fts5(source UNINDEXED,id UNINDEXED,body,tokenize='unicode61');
          CREATE TABLE hgcn_search_versions(source TEXT NOT NULL,id TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(source,id));

          CREATE TRIGGER hgcn_ingest_insert AFTER INSERT ON items BEGIN
            INSERT OR IGNORE INTO hgcn_ingest(source,id) VALUES(NEW.source,NEW.id);
          END;
          CREATE TRIGGER feed_relation_insert AFTER INSERT ON feed_relation_pairs BEGIN
            UPDATE feed_meta SET value=CAST(value AS INTEGER)+1 WHERE key='relation_version';
          END;
          CREATE TRIGGER feed_relation_update AFTER UPDATE ON feed_relation_pairs
          WHEN OLD.key IS NOT NEW.key OR OLD.left_path IS NOT NEW.left_path OR OLD.right_path IS NOT NEW.right_path
            OR OLD.left_hash IS NOT NEW.left_hash OR OLD.right_hash IS NOT NEW.right_hash OR OLD.expires_at IS NOT NEW.expires_at
            OR json_extract(OLD.output,'$.verdict') IS NOT json_extract(NEW.output,'$.verdict')
            OR json_extract(OLD.output,'$.policy') IS NOT json_extract(NEW.output,'$.policy') BEGIN
            UPDATE feed_meta SET value=CAST(value AS INTEGER)+1 WHERE key='relation_version';
          END;
          CREATE TRIGGER feed_relation_delete AFTER DELETE ON feed_relation_pairs BEGIN
            UPDATE feed_meta SET value=CAST(value AS INTEGER)+1 WHERE key='relation_version';
          END;
          CREATE TRIGGER feed_plan_insert AFTER INSERT ON items BEGIN
            INSERT INTO feed_planning VALUES (NEW.source,NEW.id,'') ON CONFLICT(source,id) DO UPDATE SET due_at='';
          END;
          CREATE TRIGGER feed_plan_update AFTER UPDATE ON items
          WHEN OLD.content_hash IS NOT NEW.content_hash OR OLD.first_seen IS NOT NEW.first_seen
            OR json_remove(OLD.data,'$.observedAt') IS NOT json_remove(NEW.data,'$.observedAt') BEGIN
            INSERT INTO feed_planning VALUES (NEW.source,NEW.id,'') ON CONFLICT(source,id) DO UPDATE SET due_at='';
          END;
          CREATE TRIGGER feed_content_insert AFTER INSERT ON feed_summaries BEGIN
            UPDATE feed_meta SET value=CAST(value AS INTEGER)+1 WHERE key='content_version';
          END;
          CREATE TRIGGER feed_content_update AFTER UPDATE ON feed_summaries WHEN OLD.accepted IS NOT NEW.accepted BEGIN
            UPDATE feed_meta SET value=CAST(value AS INTEGER)+1 WHERE key='content_version';
          END;
          CREATE TRIGGER feed_excluded_insert AFTER INSERT ON feed_excluded BEGIN
            UPDATE feed_meta SET value=CAST(value AS INTEGER)+1 WHERE key='content_version';
          END;
          CREATE TRIGGER feed_plan_job_delete AFTER DELETE ON feed_jobs BEGIN
            INSERT INTO feed_planning SELECT OLD.source,OLD.id,'' WHERE EXISTS(SELECT 1 FROM items i WHERE i.source=OLD.source AND i.id=OLD.id)
              AND NOT EXISTS(SELECT 1 FROM hgcn_expired e WHERE e.source=OLD.source AND e.id=OLD.id)
              ON CONFLICT(source,id) DO UPDATE SET due_at='';
          END;
          CREATE TRIGGER feed_content_delete AFTER DELETE ON feed_summaries BEGIN
            UPDATE feed_meta SET value=CAST(value AS INTEGER)+1 WHERE key='content_version';
            INSERT INTO feed_planning SELECT OLD.source,OLD.id,'' WHERE EXISTS(SELECT 1 FROM items i WHERE i.source=OLD.source AND i.id=OLD.id)
              AND NOT EXISTS(SELECT 1 FROM hgcn_expired e WHERE e.source=OLD.source AND e.id=OLD.id)
              ON CONFLICT(source,id) DO UPDATE SET due_at='';
          END;
          CREATE TRIGGER feed_excluded_delete AFTER DELETE ON feed_excluded BEGIN
            UPDATE feed_meta SET value=CAST(value AS INTEGER)+1 WHERE key='content_version';
            INSERT INTO feed_planning SELECT OLD.source,OLD.id,'' WHERE EXISTS(SELECT 1 FROM items i WHERE i.source=OLD.source AND i.id=OLD.id)
              AND NOT EXISTS(SELECT 1 FROM hgcn_expired e WHERE e.source=OLD.source AND e.id=OLD.id)
              ON CONFLICT(source,id) DO UPDATE SET due_at='';
          END;
          PRAGMA user_version = 4;
        `);
        this.db.prepare('INSERT INTO feed_meta VALUES (?,?)').run('cutoff', cutoff);
        this.db.prepare('INSERT INTO feed_meta VALUES (?,?)').run('round_robin', '');
        this.db.prepare('INSERT INTO feed_meta VALUES (?,?)').run('relation_version', '0');
        this.db.prepare('INSERT INTO feed_meta VALUES (?,?)').run('content_version', '0');
      }).immediate();
    }
  }
  acquireLease(owner: string): void {
    const now = Date.now();
    const acquired = this.statement(`INSERT INTO job_lease VALUES (1,?,?)
      ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE job_lease.expires<=?`)
      .run(owner, new Date(now + 120_000).toISOString(), new Date(now).toISOString());
    if (acquired.changes !== 1) throw new Error(`Another ${PRODUCT_NAME} job holds the database lease`);
    this.leaseOwner = owner;
    this.leaseRenewedAt = now;
  }
  renewLease(owner: string): void {
    const now = Date.now();
    if (this.statement('UPDATE job_lease SET expires=? WHERE id=1 AND owner=? AND expires>?').run(new Date(now + 120_000).toISOString(), owner, new Date(now).toISOString()).changes !== 1) throw new Error('Lost database job lease');
    if (this.leaseOwner === owner) this.leaseRenewedAt = now;
  }
  assertLease(): void {
    if (!this.leaseOwner) return;
    const now = Date.now();
    if (now - this.leaseRenewedAt >= 5000) {
      this.renewLease(this.leaseOwner);
      return;
    }
    const row = this.statement('SELECT owner,expires FROM job_lease WHERE id=1').get() as
      | { owner: string; expires: string }
      | undefined;
    if (!row || row.owner !== this.leaseOwner || Date.parse(row.expires) <= now) {
      throw new Error('Lost database job lease');
    }
  }
  heartbeatRun(id: string, owner: string, at: string): boolean {
    return this.db.transaction(() => {
      this.renewLease(owner);
      this.runs.heartbeat(at, id, owner);
      return Boolean(this.runs.cancellation(id)?.cancel);
    })();
  }
  releaseLease(owner: string): void {
    this.statement('DELETE FROM job_lease WHERE id=1 AND owner=?').run(owner);
    if (this.leaseOwner === owner) {
      this.leaseOwner = undefined;
      this.leaseRenewedAt = 0;
    }
  }
  validateArchiveReservation(post: ArchiveReference) { validateArchiveReservation(this, post); }
  validateArchivePost(path: string, post: ArchivePost | undefined) { validateArchivePost(this, path, post); }
  importArchiveSnapshot(input: ArchiveImport, signal?: AbortSignal) { importArchiveSnapshot(this, input, signal); }
  maintainArchiveSnapshot(input: ArchiveMaintenance, signal?: AbortSignal) { maintainArchiveSnapshot(this, input, signal); }
  acceptSummaries(batch: string, rows: contentWrites.SummaryAcceptance[]) { contentWrites.acceptSummaries(this, batch, rows); }
  rejectCachedSummaries(rows: contentWrites.SummaryIdentity[], error: string) { contentWrites.rejectCachedSummaries(this, rows, error); }
  startSummaryAttempt(batch: string, workspace: string, rows: contentWrites.SummaryIdentity[]) { contentWrites.startSummaryAttempt(this, batch, workspace, rows); }
  failSummaryBatch(batch: string, error: string, rows: { source: string; id: string; state: string; next: string }[]) { contentWrites.failSummaryBatch(this, batch, error, rows); }
  recordPublications(identities: Iterable<[string, string]>, initialize = false, signal?: AbortSignal) { contentWrites.recordPublications(this, identities, initialize, signal); }
  commitSelection(source: string, day: string, policy: string, at: string, rows: contentWrites.SelectionRow[]) { contentWrites.commitSelection(this, source, day, policy, at, rows); }
  moveSelections(source: string, rows: { id: string; day: string }[]) { contentWrites.moveSelections(this, source, rows); }
  recordRankings(rows: contentWrites.RankingEvidence[], snapshot?: { source: string; stream: string; window: string; at: string }, signal?: AbortSignal) { contentWrites.recordRankings(this, rows, snapshot, signal); }
  replaceRelations(rows: Parameters<typeof contentWrites.replaceRelations>[1]) { contentWrites.replaceRelations(this, rows); }
  totalChanges(): number { return this.db.prepare('SELECT total_changes() n').get().n; }
  modelCallRecords(): { model: string; status: string; usage: string | null }[] { return this.db.prepare('SELECT model,status,usage FROM agent_calls').all(); }
  quickCheck() { return this.db.pragma('quick_check'); }
  ownedWorkspaces(): { kind: 'batch' | 'task'; id: string; workspace: string }[] {
    return [...this.db.prepare("SELECT 'batch' kind,id,workspace FROM feed_batches WHERE workspace!=''").all(), ...this.db.prepare("SELECT 'task' kind,key id,workspace FROM feed_tasks WHERE workspace!=''").all()];
  }
  selectionCandidates(source: string, range?: { start: string; end: string }) { return selectionCandidates(this.db, source, range); }
  summaryQueue(scope: SummaryQueueScope) { return summaryQueue(this.db, scope, (key, value) => this.setMeta(key, value)); }
  close(): void { this.transport?.close?.(); this.statements.clear(); this.db.close(); }
  channel(source: string, stream: string, channel: string): ChannelState | undefined {
    return this.statement('SELECT * FROM channel_state WHERE source=? AND stream=? AND channel=?').get(source, stream, channel) as ChannelState | undefined;
  }
  extracted<T>(key: string, body: string, parse: () => T): T {
    const digest = hash(body), row = this.statement('SELECT body_hash,data FROM enrichment_extractions WHERE key=?').get(key) as { body_hash: string; data: string } | undefined;
    if (row?.body_hash === digest) {
      const at = nowIso();
      this.statement('UPDATE enrichment_extractions SET last_used_at=? WHERE key=? AND substr(last_used_at,1,10)<substr(?,1,10)').run(at, key, at);
      return JSON.parse(row.data) as T;
    }
    const result = parse();
    this.statement('INSERT OR REPLACE INTO enrichment_extractions VALUES (?,?,?,?)').run(key, digest, JSON.stringify(result), nowIso());
    return result;
  }
  // Both callers own a transaction. Admission stores evidence without changing
  // collection checkpoints, scheduling or coverage.
  private persistItems(source: string, stream: string, _channel: string, items: readonly Item[], explicitAdmission = false): number {
    const upsertItem = this.statement(
      "INSERT INTO items VALUES (?,?,?,?,?,?,?) ON CONFLICT(source,id) DO UPDATE SET published_at=excluded.published_at,last_seen=excluded.last_seen,data=excluded.data,content_hash=excluded.content_hash WHERE items.content_hash IS NOT excluded.content_hash OR items.published_at IS NOT excluded.published_at OR json_remove(items.data,'$.observedAt') IS NOT json_remove(excluded.data,'$.observedAt')",
    );
    let newItems = 0;
    const known = this.statement('SELECT 1 FROM items WHERE source=? AND id=?');
    const cutoff = explicitAdmission ? undefined : this.meta('cutoff');
    const cutoffMs = cutoff ? Date.parse(cutoff) : NaN;
    for (const item of items) {
      if (this.retention.expired(source, item.id)) continue;
      const exists = !!known.get(source, item.id);
      const admitted = explicitAdmission || !!this.statement('SELECT 1 FROM hgcn_admissions WHERE source=? AND id=?').get(source, item.id);
      if (!exists && !admitted && item.basis !== 'observed' && Number.isFinite(cutoffMs) && Date.parse(item.publishedAt) < cutoffMs) continue;
      if (!exists) newItems++;
      const ranking = rankingObservation(item);
      const data = JSON.stringify({ ...item, ...(ranking ? { ranking } : {}), ...(admitted ? { metadata: { ...item.metadata, hgcnExplicitAdmission: true } } : {}) });
      const contentHash = hash({ title: item.title, text: item.text, url: item.url, author: item.author, ...(item.media?.length ? { media: item.media } : {}) });
      upsertItem.run(source, item.id, item.publishedAt, item.observedAt, item.observedAt, data, contentHash);
      this.statement('INSERT OR IGNORE INTO hgcn_subscriptions VALUES(?,?,?)').run(source, item.id, stream);
      if (ranking) this.saveRanking(source, item.id, ranking);
    }
    return newItems;
  }
  saveCollection(source: string, stream: string, channel: string, result: Collection, nextAttempt: string, attemptedAt = result.coverage.to): { newItems: number } {
    return this.db.transaction(() => {
      const newItems = this.persistItems(source, stream, channel, result.items);
      if (result.ranking && (result.coverage.status === 'complete' || result.coverage.status === 'partial')) this.saveRankSnapshot(source, stream, result.ranking.window, result.coverage.to);
      const previous = this.channel(source, stream, channel);
      const successful = result.coverage.status === 'complete' || result.coverage.status === 'partial';
      this.statement('INSERT OR REPLACE INTO channel_state VALUES (?,?,?,?,?,?,?,?,?)').run(source, stream, channel,
        successful ? result.cursor ?? previous?.cursor ?? null : previous?.cursor ?? null,
        successful ? result.coverage.to : previous?.last_success ?? null, attemptedAt, nextAttempt, result.coverage.status, JSON.stringify(result.coverage.notes));
      if (result.coverage.status !== 'complete') this.statement('INSERT INTO gaps(source,stream,channel,at,details) VALUES (?,?,?,?,?)').run(source, stream, channel, attemptedAt, JSON.stringify(result.coverage));
      return { newItems };
    })();
  }
  saveRanking(source: string, id: string, ranking: RankingObservation): boolean {
    if (!Number.isFinite(ranking.score)) throw new Error('Invalid selection score');
    const observedAt = new Date(ranking.observedAt).toISOString();
    return this.statement('INSERT INTO feed_rankings VALUES (?,?,?,?) ON CONFLICT(source,id) DO UPDATE SET data=excluded.data,observed_at=excluded.observed_at WHERE julianday(excluded.observed_at)>=julianday(feed_rankings.observed_at)').run(source, id, JSON.stringify({ ...ranking, observedAt }), observedAt).changes === 1;
  }
  saveRankSnapshot(source: string, stream: string, window: string, observedAt: string): void {
    this.statement('INSERT INTO feed_rank_snapshots VALUES (?,?,?,?) ON CONFLICT(source,stream,window) DO UPDATE SET observed_at=excluded.observed_at WHERE excluded.observed_at>=feed_rank_snapshots.observed_at').run(source, stream, window, observedAt);
  }
  private currentRankingItem(source: string, id: string, observedAt: string): Item | undefined {
    const row = this.statement('SELECT i.data,r.observed_at FROM items i LEFT JOIN feed_rankings r ON r.source=i.source AND r.id=i.id WHERE i.source=? AND i.id=?').get(source, id) as { data: string; observed_at: string | null } | undefined;
    if (!row) return;
    const item = JSON.parse(row.data) as Item, incoming = new Date(observedAt).getTime();
    if (!Number.isFinite(incoming)) throw new Error('Invalid ranking observation timestamp');
    // Older evidence must not restore an older metric or inactive state after
    // a more recent collection, ranking observation or deletion check.
    const timestamps = [row.observed_at, item.observedAt, item.ranking?.observedAt, item.metadata?.rankingInactiveAt];
    if (timestamps.some(timestamp => typeof timestamp === 'string' && Date.parse(timestamp) > incoming)) return;
    return item;
  }
  updateRankingItem(source: string, id: string, ranking: RankingObservation, metrics: Metrics): boolean {
    const update = () => {
      const item = this.currentRankingItem(source, id, ranking.observedAt);
      if (!item || !this.saveRanking(source, id, ranking)) return false;
      const metadata = { ...item.metadata }; delete metadata.rankingInactive; delete metadata.rankingInactiveAt;
      this.statement('UPDATE items SET data=? WHERE source=? AND id=?').run(JSON.stringify({ ...item, metrics: { ...item.metrics, ...metrics }, ranking: { ...ranking, observedAt: new Date(ranking.observedAt).toISOString() }, metadata }), source, id);
      return true;
    };
    return this.db.inTransaction ? update() : this.db.transaction(() => { this.assertLease(); return update(); })();
  }
  markRankingInactive(source: string, id: string, observedAt: string): boolean {
    const update = () => {
      const item = this.currentRankingItem(source, id, observedAt);
      if (!item) return false;
      this.statement('UPDATE items SET data=? WHERE source=? AND id=?').run(JSON.stringify({ ...item, metadata: { ...item.metadata, rankingInactive: true, rankingInactiveAt: new Date(observedAt).toISOString() } }), source, id);
      return true;
    };
    return this.db.inTransaction ? update() : this.db.transaction(() => { this.assertLease(); return update(); })();
  }
  isSelected(source: string, id: string, existing = false): boolean {
    if (this.statement('SELECT 1 FROM hgcn_admissions WHERE source=? AND id=?').get(source, id)) return true;
    if (!this.meta('selection_policy:' + source)) return true;
    const row = this.statement('SELECT selected FROM feed_selection WHERE source=? AND id=?').get(source, id) as { selected: number } | undefined;
    return row ? row.selected === 1 : existing;
  }
  items(source: string, start?: string, end?: string): Item[] {
    const clauses = [start ? 'julianday(published_at)>=julianday(?)' : '', end ? 'julianday(published_at)<julianday(?)' : ''].filter(Boolean);
    const args = [source, ...(start ? [start] : []), ...(end ? [end] : [])];
    const rows = this.statement(`SELECT data FROM items WHERE source=? ${clauses.length ? 'AND ' + clauses.join(' AND ') : ''} ORDER BY julianday(published_at),id`).all(...args) as { data: string }[];
    return rows.map(row => JSON.parse(row.data) as Item);
  }
  states(): ChannelState[] { return this.statement('SELECT * FROM channel_state ORDER BY source,stream,channel').all() as ChannelState[]; }
  meta(key: string): string | undefined { return (this.statement('SELECT value FROM feed_meta WHERE key=?').get(key) as { value: string } | undefined)?.value; }
  setMeta(key: string, value: string): void {
    if (this.meta(key) !== value) this.statement('INSERT INTO feed_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE feed_meta.value IS NOT excluded.value').run(key, value);
  }
  itemNumber(source: string, id: string, day: string): number {
    const existing = this.statement('SELECT number FROM feed_item_paths WHERE source=? AND id=? AND day=?').get(source, id, day) as { number: number } | undefined;
    if (existing) return existing.number;
    return this.db.transaction(() => {
      const existing = this.statement('SELECT number FROM feed_item_paths WHERE source=? AND id=? AND day=?').get(source, id, day) as { number: number } | undefined;
      if (existing) return existing.number;
      const { number } = this.statement('SELECT COALESCE(MAX(number),0)+1 AS number FROM feed_item_paths WHERE source=? AND day=?').get(source, day) as { number: number };
      this.statement('INSERT INTO feed_item_paths VALUES (?,?,?,?)').run(source, id, day, number);
      return number;
    })();
  }
  startCall(report: string, model: string, maxDaily: number, backend = 'opencode', account = 'default'): number {
    return this.db.transaction(() => {
      const day = nowIso().slice(0, 10);
      const budgetKey = JSON.stringify([backend, account, model]);
      const { count } = this.statement('SELECT count(*) AS count FROM agent_calls WHERE at>=? AND model=?').get(day, budgetKey) as { count: number };
      if (count >= maxDaily) throw new QuotaDeferred(`Agent daily call limit (${maxDaily}) reached; task retained`);
      return Number(this.statement('INSERT INTO agent_calls(at,report_key,model,status) VALUES (?,?,?,?)').run(nowIso(), report, budgetKey, 'running').lastInsertRowid);
    })();
  }
  finishCall(id: number, status: string, usage: unknown): void { this.statement('UPDATE agent_calls SET status=?,usage=? WHERE id=?').run(status, JSON.stringify(usage ?? null), id); }
  async backup(path: string): Promise<void> { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); await this.db.backup(path); chmodSync(path, 0o600); }
}
export class QuotaDeferred extends Error { }
