import type { PoolClient } from 'pg';
import type { Access } from './memory.mts';
import { MemoryStorage } from './storage.mts';
import { ProvenanceGraph, type GraphOptions, type NodeRow, type EdgeRow } from './provenance.mts';

export class ProvenanceStorage {
  private readonly storage: MemoryStorage;
  private readonly options: GraphOptions;
  constructor(storage: MemoryStorage, options: GraphOptions = {}) { this.storage = storage; this.options = options; }

  async load(access: Access): Promise<{ revision: number; graph: ProvenanceGraph }> {
    return this.#transaction(access, async client => {
      const head = await client.query<{ revision: string; snapshot_exists:boolean }>('SELECT revision::text,EXISTS(SELECT 1 FROM provenance_revisions r WHERE r.tenant_id=provenance_heads.tenant_id AND r.collective_id=provenance_heads.collective_id AND r.revision=provenance_heads.revision) AS snapshot_exists FROM provenance_heads WHERE tenant_id=$1 AND collective_id=$2', [access.tenant, access.collective]);
      const revision = Number(head.rows[0]?.revision ?? 0);
      if (!Number.isSafeInteger(revision) || revision < 0) throw Error('Corrupt provenance revision');
      if (revision === 0) return { revision, graph: new ProvenanceGraph(access.tenant, this.options) };
      if(!head.rows[0]?.snapshot_exists)throw Error('Missing provenance snapshot');
      const [nodes, edges] = await Promise.all([
        client.query<NodeRow>('SELECT tenant_id,node_id,kind,attrs FROM provenance_nodes WHERE tenant_id=$1 AND collective_id=$2 AND revision=$3 ORDER BY node_id', [access.tenant, access.collective, revision]),
        client.query<EdgeRow>('SELECT tenant_id,edge_kind,from_id,from_kind,to_id,to_kind FROM provenance_edges WHERE tenant_id=$1 AND collective_id=$2 AND revision=$3 ORDER BY edge_kind,from_id,to_id', [access.tenant, access.collective, revision]),
      ]);
      return { revision, graph: ProvenanceGraph.fromEdgeRows(access.tenant, edges.rows, nodes.rows, this.options) };
    });
  }

  async save(access: Access, graph: ProvenanceGraph, expectedRevision: number): Promise<number> {
    this.#validateAccess(access);
    if (graph.tenant !== access.tenant) throw Error('Provenance tenant mismatch');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) throw Error('Invalid expected revision');
    const nodes = graph.toNodeRows(), edges = graph.toEdgeRows();
    if (nodes.some(row => row.tenant_id !== access.tenant) || edges.some(row => row.tenant_id !== access.tenant)) throw Error('Provenance tenant mismatch');
    ProvenanceGraph.fromEdgeRows(access.tenant,edges,nodes,this.options);
    return this.#transaction(access, async client => {
      await client.query('INSERT INTO provenance_heads(tenant_id,collective_id,revision) VALUES($1,$2,0) ON CONFLICT DO NOTHING', [access.tenant, access.collective]);
      const current = await client.query<{ revision: string }>('SELECT revision::text FROM provenance_heads WHERE tenant_id=$1 AND collective_id=$2 FOR UPDATE', [access.tenant, access.collective]);
      const revision = Number(current.rows[0]?.revision);
      if (revision !== expectedRevision) throw Error('Stale provenance revision');
      const next = revision + 1;
      await client.query('INSERT INTO provenance_revisions(tenant_id,collective_id,revision) VALUES($1,$2,$3)', [access.tenant, access.collective, next]);
      for (const row of nodes) await client.query('INSERT INTO provenance_nodes(tenant_id,collective_id,revision,node_id,kind,attrs) VALUES($1,$2,$3,$4,$5,$6)', [access.tenant, access.collective, next, row.node_id, row.kind, row.attrs]);
      for (const row of edges) await client.query('INSERT INTO provenance_edges(tenant_id,collective_id,revision,edge_kind,from_id,from_kind,to_id,to_kind) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [access.tenant, access.collective, next, row.edge_kind, row.from_id, row.from_kind, row.to_id, row.to_kind]);
      const updated = await client.query('UPDATE provenance_heads SET revision=$3 WHERE tenant_id=$1 AND collective_id=$2 AND revision=$4', [access.tenant, access.collective, next, revision]);
      if (updated.rowCount !== 1) throw Error('Stale provenance revision');
      return next;
    });
  }

  #validateAccess(access: Access): void {
    if (!access || typeof access.tenant !== 'string' || !access.tenant || typeof access.collective !== 'string' || !access.collective) throw Error('Authenticated tenant and collective required');
  }
  #transaction<T>(access: Access, action: (client: PoolClient) => Promise<T>): Promise<T> {
    this.#validateAccess(access);
    return this.storage.transaction(access.tenant, async client => {
      await client.query("SELECT set_config('app.collective_id',$1,true)", [access.collective]);
      return action(client);
    });
  }
}
