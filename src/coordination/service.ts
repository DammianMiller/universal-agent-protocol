import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { CoordinationDatabase, getDefaultCoordinationDbPath } from './database.js';
import { declareIncident } from './incident-store.js';
import { DeployBatcher } from './deploy-batcher.js';
import type {
  AgentRegistryEntry,
  AgentMessage,
  WorkClaim,
  WorkAnnouncement,
  WorkOverlap,
  CollaborationSuggestion,
  DeployAction,
  CoordinationStatus,
  AgentStatus,
  MessageType,
  MessageChannel,
  ClaimType,
  WorkIntentType,
  ConflictRisk,
  DeployActionType,
  DeployStatus,
  MessagePayload,
  BoardKind,
  BoardPost,
  Finding,
  FindingStatus,
  StagedWork,
  StagedStatus,
  Challenge,
  Submission,
  LeaderboardEntry,
} from '../types/coordination.js';

export interface CoordinationServiceConfig {
  dbPath?: string;
  sessionId?: string;
  heartbeatIntervalMs?: number;
  claimExpiryMs?: number;
}

export class CoordinationService {
  private db: Database.Database;
  private dbPath: string;
  private sessionId: string;
  private heartbeatIntervalMs: number;
  private claimExpiryMs: number;

  constructor(config: CoordinationServiceConfig = {}) {
    this.dbPath = config.dbPath || getDefaultCoordinationDbPath();
    this.db = CoordinationDatabase.getInstance(this.dbPath).getDatabase();
    this.sessionId = config.sessionId || randomUUID();
    this.heartbeatIntervalMs = config.heartbeatIntervalMs || 30000;
    this.claimExpiryMs = config.claimExpiryMs || 300000; // 5 minutes
  }

  // ==================== Agent Lifecycle ====================

  /**
   * Register an agent. Pass `id` to register under a stable, caller-chosen
   * identifier so other agents can address it directly (announce/send/heartbeat
   * all require a known id); omit it for an auto-generated UUID. Re-registering
   * an existing id is idempotent — it reactivates the agent and refreshes its
   * metadata rather than failing on the primary-key conflict.
   */
  register(name: string, capabilities?: string[], worktreeBranch?: string, id?: string): string {
    const agentId = id || randomUUID();
    const now = new Date().toISOString();

    const stmt = this.db.prepare(`
      INSERT INTO agent_registry (id, name, session_id, status, worktree_branch, started_at, last_heartbeat, capabilities)
      VALUES (?, ?, ?, 'active', ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        session_id = excluded.session_id,
        status = 'active',
        worktree_branch = excluded.worktree_branch,
        last_heartbeat = excluded.last_heartbeat,
        capabilities = excluded.capabilities
    `);

    stmt.run(
      agentId,
      name,
      this.sessionId,
      worktreeBranch || null,
      now,
      now,
      capabilities ? JSON.stringify(capabilities) : null
    );
    return agentId;
  }

  heartbeat(agentId: string): void {
    const stmt = this.db.prepare(`
      UPDATE agent_registry
      SET last_heartbeat = ?
      WHERE id = ?
    `);
    stmt.run(new Date().toISOString(), agentId);
  }

  updateStatus(agentId: string, status: AgentStatus, currentTask?: string): void {
    const stmt = this.db.prepare(`
      UPDATE agent_registry
      SET status = ?, current_task = ?, last_heartbeat = ?
      WHERE id = ?
    `);
    stmt.run(status, currentTask || null, new Date().toISOString(), agentId);
  }

  deregister(agentId: string): void {
    // Release all claims
    this.releaseAllClaims(agentId);

    // Update status
    const stmt = this.db.prepare(`
      UPDATE agent_registry
      SET status = 'completed'
      WHERE id = ?
    `);
    stmt.run(agentId);
  }

  getAgent(agentId: string): AgentRegistryEntry | null {
    const stmt = this.db.prepare(`
      SELECT id, name, session_id as sessionId, status, current_task as currentTask,
             worktree_branch as worktreeBranch, started_at as startedAt, 
             last_heartbeat as lastHeartbeat, capabilities
      FROM agent_registry
      WHERE id = ?
    `);
    const row = stmt.get(agentId) as Record<string, unknown> | undefined;
    if (!row) return null;

    return {
      ...row,
      capabilities: row.capabilities ? JSON.parse(row.capabilities as string) : undefined,
    } as AgentRegistryEntry;
  }

  getActiveAgents(): AgentRegistryEntry[] {
    const stmt = this.db.prepare(`
      SELECT id, name, session_id as sessionId, status, current_task as currentTask,
             worktree_branch as worktreeBranch, started_at as startedAt, 
             last_heartbeat as lastHeartbeat, capabilities
      FROM agent_registry
      WHERE status IN ('active', 'idle')
      ORDER BY started_at DESC
    `);
    const rows = stmt.all() as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      ...row,
      capabilities: row.capabilities ? JSON.parse(row.capabilities as string) : undefined,
    })) as AgentRegistryEntry[];
  }

  // Cleanup stale agents (no heartbeat for too long)
  cleanupStaleAgents(): number {
    const cutoff = new Date(Date.now() - this.heartbeatIntervalMs * 3).toISOString();
    return this.cleanupAgentsOlderThan(cutoff);
  }

  // Cleanup agents with heartbeat older than a specific duration in hours
  cleanupStaleAgentsByTime(hours: number = 24): number {
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    return this.cleanupAgentsOlderThan(cutoff);
  }

  private cleanupAgentsOlderThan(cutoff: string): number {
    // Get stale agents
    const staleStmt = this.db.prepare(`
      SELECT id FROM agent_registry
      WHERE status IN ('active', 'idle') AND last_heartbeat < ?
    `);
    const staleAgents = staleStmt.all(cutoff) as Array<{ id: string }>;

    // Release their claims and complete their announcements
    for (const agent of staleAgents) {
      this.releaseAllClaims(agent.id);
      this.db
        .prepare(
          `
        UPDATE work_announcements SET completed_at = ?
        WHERE agent_id = ? AND completed_at IS NULL
      `
        )
        .run(new Date().toISOString(), agent.id);
    }

    // Mark as failed
    const updateStmt = this.db.prepare(`
      UPDATE agent_registry
      SET status = 'failed'
      WHERE status IN ('active', 'idle') AND last_heartbeat < ?
    `);
    const result = updateStmt.run(cutoff);
    return result.changes;
  }

  // ==================== Work Claims ====================

  claimResource(agentId: string, resource: string, claimType: ClaimType = 'exclusive'): boolean {
    this.ensureAgentIsRegistered(agentId);

    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + this.claimExpiryMs).toISOString();

    // Wrap check-then-insert in a transaction to prevent race conditions
    // where two agents could simultaneously acquire "exclusive" claims
    const claimTransaction = this.db.transaction(() => {
      // Check for existing active claims on this resource
      const checkStmt = this.db.prepare(`
        SELECT agent_id, claim_type FROM work_claims
        WHERE resource = ? AND (expires_at IS NULL OR expires_at > ?)
      `);
      const existing = checkStmt.get(resource, now) as
        | { agent_id: string; claim_type: string }
        | undefined;

      if (existing) {
        if (existing.claim_type === 'exclusive') {
          return false; // Resource already exclusively claimed
        }
        if (claimType === 'exclusive') {
          return false; // Can't get exclusive claim when shared claims exist
        }
      }

      const stmt = this.db.prepare(`
        INSERT INTO work_claims (resource, agent_id, claim_type, claimed_at, expires_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      stmt.run(resource, agentId, claimType, now, expiresAt);
      return true;
    });

    try {
      return claimTransaction() as boolean;
    } catch {
      return false; // Constraint violation or transaction conflict
    }
  }

  releaseResource(agentId: string, resource: string): void {
    const stmt = this.db.prepare(`
      DELETE FROM work_claims
      WHERE agent_id = ? AND resource = ?
    `);
    stmt.run(agentId, resource);
  }

  releaseAllClaims(agentId: string): void {
    const stmt = this.db.prepare(`
      DELETE FROM work_claims
      WHERE agent_id = ?
    `);
    stmt.run(agentId);
  }

  isResourceClaimed(resource: string): string | null {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      SELECT agent_id FROM work_claims
      WHERE resource = ? AND claim_type = 'exclusive'
        AND (expires_at IS NULL OR expires_at > ?)
    `);
    const row = stmt.get(resource, now) as { agent_id: string } | undefined;
    return row?.agent_id || null;
  }

  getResourceClaims(resource: string): WorkClaim[] {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      SELECT id, resource, agent_id as agentId, claim_type as claimType,
             claimed_at as claimedAt, expires_at as expiresAt
      FROM work_claims
      WHERE resource = ? AND (expires_at IS NULL OR expires_at > ?)
    `);
    return stmt.all(resource, now) as WorkClaim[];
  }

  getAgentClaims(agentId: string): WorkClaim[] {
    const stmt = this.db.prepare(`
      SELECT id, resource, agent_id as agentId, claim_type as claimType,
             claimed_at as claimedAt, expires_at as expiresAt
      FROM work_claims
      WHERE agent_id = ?
    `);
    return stmt.all(agentId) as WorkClaim[];
  }

  // ==================== Work Announcements (Collaborative) ====================
  // NOTE: Agents work in isolated git worktrees, so they don't NEED to claim resources.
  // Announcements are informational - they help optimize velocity and minimize merge conflicts.

  /**
   * Announce intent to work on a resource. Does NOT lock - just informs other agents.
   * Returns overlap info if other agents are also working on related resources.
   */
  announceWork(
    agentId: string,
    resource: string,
    intentType: WorkIntentType,
    options: {
      description?: string;
      filesAffected?: string[];
      estimatedMinutes?: number;
    } = {}
  ): {
    announcement: WorkAnnouncement;
    overlaps: WorkOverlap[];
    suggestions: CollaborationSuggestion[];
  } {
    const now = new Date().toISOString();
    const agent = this.ensureAgentIsRegistered(agentId, {
      fallbackName: agentId,
      lastHeartbeat: now,
    });
    const estimatedCompletion = options.estimatedMinutes
      ? new Date(Date.now() + options.estimatedMinutes * 60000).toISOString()
      : null;

    const stmt = this.db.prepare(`
      INSERT INTO work_announcements 
        (agent_id, agent_name, worktree_branch, intent_type, resource, description, files_affected, estimated_completion, announced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const agentName = agent.name || agentId;
    const worktreeBranch = agent.worktreeBranch || null;

    const result = stmt.run(
      agentId,
      agentName,
      worktreeBranch,
      intentType,
      resource,
      options.description || null,
      options.filesAffected ? JSON.stringify(options.filesAffected) : null,
      estimatedCompletion,
      now
    );

    const announcement: WorkAnnouncement = {
      id: result.lastInsertRowid as number,
      agentId,
      agentName: agent.name,
      worktreeBranch: agent.worktreeBranch,
      intentType,
      resource,
      description: options.description,
      filesAffected: options.filesAffected,
      estimatedCompletion: estimatedCompletion || undefined,
      announcedAt: now,
    };

    // Detect overlaps and generate suggestions
    const overlaps = this.detectOverlaps(resource, agentId);
    const suggestions = this.generateCollaborationSuggestions(agentId, resource, overlaps);

    // Broadcast to other agents about potential overlap
    if (overlaps.length > 0) {
      this.broadcast(agentId, 'coordination', {
        action: 'work_overlap_detected',
        resource,
        data: { overlaps, suggestions },
      });
    }

    return { announcement, overlaps, suggestions };
  }

  /**
   * Mark work as complete on a resource.
   */
  completeWork(agentId: string, resource: string): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE work_announcements
      SET completed_at = ?
      WHERE agent_id = ? AND resource = ? AND completed_at IS NULL
    `);
    stmt.run(now, agentId, resource);

    // Auto-queue a push for the agent's worktree branch if one exists
    const agentStmt = this.db.prepare(`
      SELECT worktree_branch FROM agent_registry WHERE id = ?
    `);
    const agent = agentStmt.get(agentId) as { worktree_branch?: string } | undefined;
    if (agent?.worktree_branch) {
      this.queueDeploy(agentId, 'push', agent.worktree_branch, {
        remote: 'origin',
        source: 'auto-complete-work',
      });
    }

    // Broadcast completion so others know merge order
    this.broadcast(agentId, 'coordination', {
      action: 'work_completed',
      resource,
    });
  }

  /**
   * Flush all pending deploy actions via the DeployBatcher.
   * Called automatically during session cleanup / pre-compact.
   */
  async flushDeploys(options: { dryRun?: boolean } = {}): Promise<{
    executed: number;
    failed: number;
  }> {
    const batcher = new DeployBatcher({
      dbPath: this.dbPath,
      dryRun: options.dryRun,
    });
    const results = await batcher.flushAll();
    const totals = { executed: 0, failed: 0 };
    for (const r of results) {
      totals.executed += r.executedActions;
      totals.failed += r.failedActions;
    }
    return totals;
  }

  /**
   * Get all active work announcements (not completed).
   */
  getActiveWork(): WorkAnnouncement[] {
    const stmt = this.db.prepare(`
      SELECT 
        wa.id, wa.agent_id as agentId, wa.agent_name as agentName,
        wa.worktree_branch as worktreeBranch, wa.intent_type as intentType,
        wa.resource, wa.description, wa.files_affected as filesAffected,
        wa.estimated_completion as estimatedCompletion, wa.announced_at as announcedAt
      FROM work_announcements wa
      JOIN agent_registry ar ON wa.agent_id = ar.id
      WHERE wa.completed_at IS NULL AND ar.status IN ('active', 'idle')
      ORDER BY wa.announced_at DESC
    `);
    const rows = stmt.all() as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      ...row,
      filesAffected: row.filesAffected ? JSON.parse(row.filesAffected as string) : undefined,
    })) as WorkAnnouncement[];
  }

  /**
   * Get work announcements for a specific resource.
   */
  getWorkOnResource(resource: string): WorkAnnouncement[] {
    const stmt = this.db.prepare(`
      SELECT 
        wa.id, wa.agent_id as agentId, wa.agent_name as agentName,
        wa.worktree_branch as worktreeBranch, wa.intent_type as intentType,
        wa.resource, wa.description, wa.files_affected as filesAffected,
        wa.estimated_completion as estimatedCompletion, wa.announced_at as announcedAt
      FROM work_announcements wa
      JOIN agent_registry ar ON wa.agent_id = ar.id
      WHERE wa.resource LIKE ? AND wa.completed_at IS NULL AND ar.status IN ('active', 'idle')
      ORDER BY wa.announced_at DESC
    `);
    const rows = stmt.all(`%${resource}%`) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      ...row,
      filesAffected: row.filesAffected ? JSON.parse(row.filesAffected as string) : undefined,
    })) as WorkAnnouncement[];
  }

  /**
   * Detect overlapping work that might cause merge conflicts.
   */
  detectOverlaps(resource: string, excludeAgentId?: string): WorkOverlap[] {
    const activeWork = this.getActiveWork();
    const overlaps: WorkOverlap[] = [];

    // Group by resource pattern (file, directory, or module)
    const resourceParts = resource.split('/');
    const directory = resourceParts.slice(0, -1).join('/');

    // Find work on same file
    const sameFile = activeWork.filter(
      (w) => w.agentId !== excludeAgentId && w.resource === resource
    );

    // Find work on same directory
    const sameDirectory = activeWork.filter(
      (w) =>
        w.agentId !== excludeAgentId &&
        w.resource !== resource &&
        w.resource.startsWith(directory + '/')
    );

    // Find work with overlapping files
    const overlappingFiles = activeWork.filter((w) => {
      if (w.agentId === excludeAgentId) return false;
      if (!w.filesAffected) return false;
      return w.filesAffected.some(
        (f) => f === resource || resource.includes(f) || f.includes(resource)
      );
    });

    if (sameFile.length > 0) {
      overlaps.push({
        resource,
        agents: sameFile.map((w) => ({
          id: w.agentId,
          name: w.agentName || 'unknown',
          intentType: w.intentType,
          worktreeBranch: w.worktreeBranch,
          description: w.description,
        })),
        conflictRisk: this.assessConflictRisk(sameFile),
        suggestion: this.generateOverlapSuggestion(sameFile, 'same_file'),
      });
    }

    if (sameDirectory.length > 0) {
      overlaps.push({
        resource: directory,
        agents: sameDirectory.map((w) => ({
          id: w.agentId,
          name: w.agentName || 'unknown',
          intentType: w.intentType,
          worktreeBranch: w.worktreeBranch,
          description: w.description,
        })),
        conflictRisk: this.assessConflictRisk(sameDirectory, 'directory'),
        suggestion: this.generateOverlapSuggestion(sameDirectory, 'same_directory'),
      });
    }

    if (overlappingFiles.length > 0) {
      overlaps.push({
        resource: 'files_overlap',
        agents: overlappingFiles.map((w) => ({
          id: w.agentId,
          name: w.agentName || 'unknown',
          intentType: w.intentType,
          worktreeBranch: w.worktreeBranch,
          description: w.description,
        })),
        conflictRisk: 'medium',
        suggestion: this.generateOverlapSuggestion(overlappingFiles, 'files_overlap'),
      });
    }

    return overlaps;
  }

  private assessConflictRisk(work: WorkAnnouncement[], type: string = 'file'): ConflictRisk {
    if (work.length === 0) return 'none';

    // Multiple agents editing same file = high risk
    const editors = work.filter(
      (w) => w.intentType === 'editing' || w.intentType === 'refactoring'
    );
    if (editors.length >= 2) return 'critical';
    if (editors.length === 1 && work.length > 1) return 'high';

    // Refactoring has higher conflict potential
    if (work.some((w) => w.intentType === 'refactoring')) return 'high';

    // Directory-level work is lower risk
    if (type === 'directory') return 'medium';

    // Review/test/document are low risk
    const lowRiskTypes: WorkIntentType[] = ['reviewing', 'testing', 'documenting'];
    if (work.every((w) => lowRiskTypes.includes(w.intentType))) return 'low';

    return 'medium';
  }

  private generateOverlapSuggestion(work: WorkAnnouncement[], type: string): string {
    const agentNames = work.map((w) => w.agentName || w.agentId.slice(0, 8)).join(', ');

    switch (type) {
      case 'same_file':
        return (
          `Multiple agents (${agentNames}) working on same file. Consider: ` +
          `1) Coordinate merge order - who finishes first should merge first, ` +
          `2) Split into non-overlapping sections, ` +
          `3) One agent waits for other to complete.`
        );

      case 'same_directory':
        return (
          `Agents (${agentNames}) working in same directory. Usually safe with worktrees, ` +
          `but watch for: import changes, shared types/interfaces, barrel files (index.ts).`
        );

      case 'files_overlap':
        return (
          `Agents (${agentNames}) have overlapping file changes. Review affected files ` +
          `and coordinate merge order to minimize conflicts.`
        );

      default:
        return `Overlap detected with ${agentNames}. Coordinate to optimize velocity.`;
    }
  }

  /**
   * Generate collaboration suggestions based on overlaps.
   */
  generateCollaborationSuggestions(
    agentId: string,
    _resource: string,
    overlaps: WorkOverlap[]
  ): CollaborationSuggestion[] {
    const suggestions: CollaborationSuggestion[] = [];

    for (const overlap of overlaps) {
      const allAgents = [agentId, ...overlap.agents.map((a) => a.id)];

      // Critical/High risk: suggest sequential work
      if (overlap.conflictRisk === 'critical' || overlap.conflictRisk === 'high') {
        suggestions.push({
          type: 'sequence',
          agents: allAgents,
          reason: `High merge conflict risk on ${overlap.resource}. Sequential work recommended.`,
          suggestedOrder: this.suggestMergeOrder(overlap),
          estimatedMergeComplexity: overlap.conflictRisk,
        });
      }

      // Medium risk: suggest merge order
      if (overlap.conflictRisk === 'medium') {
        suggestions.push({
          type: 'merge_order',
          agents: allAgents,
          reason: `Medium conflict risk. Agree on merge order to avoid rebase pain.`,
          suggestedOrder: this.suggestMergeOrder(overlap),
          estimatedMergeComplexity: 'medium',
        });
      }

      // Low risk: parallel is fine
      if (overlap.conflictRisk === 'low') {
        suggestions.push({
          type: 'parallel',
          agents: allAgents,
          reason: `Low conflict risk. Parallel work is safe. Watch for shared imports.`,
          estimatedMergeComplexity: 'low',
        });
      }
    }

    return suggestions;
  }

  private suggestMergeOrder(overlap: WorkOverlap): string[] {
    // Prefer: review/test first, then docs, then edits, then refactoring
    const priorityOrder: WorkIntentType[] = [
      'reviewing',
      'testing',
      'documenting',
      'editing',
      'refactoring',
    ];

    return overlap.agents
      .sort((a, b) => {
        const aPriority = priorityOrder.indexOf(a.intentType);
        const bPriority = priorityOrder.indexOf(b.intentType);
        return aPriority - bPriority;
      })
      .map((a) => a.name || a.id);
  }

  // ==================== Messaging ====================

  broadcast(
    fromAgent: string,
    channel: MessageChannel,
    payload: MessagePayload,
    priority = 5
  ): void {
    this.sendMessage(fromAgent, undefined, channel, 'notification', payload, priority);
  }

  send(fromAgent: string, toAgent: string, payload: MessagePayload, priority = 5): void {
    this.sendMessage(fromAgent, toAgent, 'direct', 'request', payload, priority);
  }

  // ==================== Collaboration board ====================
  // A public, re-readable feed (channel='board') every agent posts to and reads.
  // Unlike receive(), board posts are NOT marked read — they stay visible to all
  // agents, which is what makes shared findings, dead-ends and flags compound.

  postBoard(fromAgent: string, text: string, kind: BoardKind = 'note'): number {
    const stmt = this.db.prepare(`
      INSERT INTO agent_messages (channel, from_agent, to_agent, type, payload, priority, created_at)
      VALUES ('board', ?, NULL, 'notification', ?, ?, ?)
    `);
    const priority = kind === 'flag' ? 9 : kind === 'dead-end' || kind === 'norm' ? 7 : 5;
    const info = stmt.run(
      fromAgent,
      JSON.stringify({ action: 'board', kind, text }),
      priority,
      new Date().toISOString()
    );

    // A flag is a peer-escalated mistake with real consequences: open an ops
    // incident so the Post Incident Review policy engages automatically, not
    // only when someone remembers to declare one. Best-effort — a board post
    // must never fail because the incident store is unavailable. Posts that
    // are themselves incident announcements (`[incident <id>] ...`, from
    // `uap incident declare`) must not double-open.
    if (
      kind === 'flag' &&
      process.env.UAP_PIR_OFF !== '1' &&
      !text.startsWith('[incident ')
    ) {
      try {
        declareIncident(text.slice(0, 200), `board-flag by ${fromAgent}`);
      } catch {
        /* incident store unavailable — the flag post itself still succeeds */
      }
    }
    return Number(info.lastInsertRowid);
  }

  readBoard(opts: { limit?: number; sinceMinutes?: number; kind?: BoardKind } = {}): BoardPost[] {
    const params: unknown[] = [];
    let sql = `
      SELECT id, from_agent as fromAgent, payload, created_at as createdAt
      FROM agent_messages WHERE channel = 'board'
    `;
    if (opts.sinceMinutes) {
      sql += ' AND created_at >= ?';
      params.push(new Date(Date.now() - opts.sinceMinutes * 60_000).toISOString());
    }
    sql += ' ORDER BY created_at DESC, id DESC';
    if (opts.limit) {
      sql += ' LIMIT ?';
      params.push(opts.limit);
    }
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const posts = rows.map((r) => {
      let kind: BoardKind = 'note';
      let text = '';
      try {
        const p = JSON.parse(r.payload as string);
        kind = (p.kind as BoardKind) ?? 'note';
        text = String(p.text ?? '');
      } catch {
        /* leave defaults */
      }
      return {
        id: r.id as number,
        fromAgent: (r.fromAgent as string) ?? undefined,
        kind,
        text,
        createdAt: r.createdAt as string,
      } as BoardPost;
    });
    return opts.kind ? posts.filter((p) => p.kind === opts.kind) : posts;
  }

  /** Compact board digest for per-turn context injection (reactor/session-start). */
  formatBoardForContext(limit = 8): string {
    const posts = this.readBoard({ limit, sinceMinutes: 60 * 24 });
    if (posts.length === 0) return '';
    const icon: Record<BoardKind, string> = {
      note: '•',
      finding: '✅',
      'dead-end': '⛔',
      flag: '🚩',
      handoff: '🤝',
      norm: '📏',
    };
    const lines = posts
      .reverse()
      .map((p) => `  ${icon[p.kind]} [${p.kind}] ${p.fromAgent ? p.fromAgent.slice(0, 12) + ': ' : ''}${p.text}`);
    return lines.join('\n');
  }

  /**
   * Compact digest of open handoff posts, for surfaces agents check by default
   * (task list, agent status). Peers post handoffs to the collaboration board,
   * and agents that only ever run `task list` never see them — this is the
   * bridge. Returns '' when there are no recent handoffs.
   */
  handoffDigest(limit = 10, sinceMinutes = 60 * 24 * 7): string {
    const posts = this.readBoard({ kind: 'handoff', limit, sinceMinutes });
    if (posts.length === 0) return '';
    return posts
      .slice()
      .reverse()
      .map((p) => {
        const firstLine = p.text.split('\n')[0] ?? '';
        const who = p.fromAgent ? `${p.fromAgent.slice(0, 16)}: ` : '';
        const text = firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine;
        return `  🤝 [#${p.id}] ${who}${text}`;
      })
      .join('\n');
  }

  // ==================== Findings ledger ====================
  // Tracked claims with mutable status + lineage. Layered on the board: proposing
  // a finding also posts it; disputing one raises an integrity flag. This is the
  // "discoveries & reversals" + "flag, don't exploit" behavior made durable.

  proposeFinding(agentId: string, claim: string, evidence?: string, supersedes?: number): number {
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO findings (agent_id, claim, status, evidence, supersedes, created_at, updated_at)
         VALUES (?, ?, 'proposed', ?, ?, ?, ?)`
      )
      .run(agentId, claim, evidence ?? null, supersedes ?? null, now, now);
    const id = Number(info.lastInsertRowid);
    // Surface on the board so peers can verify/challenge it.
    this.postBoard(agentId, `finding #${id}: ${claim}`, 'finding');
    return id;
  }

  /** Set a finding's status. 'disputed' raises an integrity flag on the board. */
  updateFinding(
    id: number,
    status: FindingStatus,
    opts: { byAgent?: string; resolution?: string; supersedes?: number } = {}
  ): boolean {
    const existing = this.getFinding(id);
    if (!existing) return false;
    this.db
      .prepare(
        `UPDATE findings SET status = ?, resolution = COALESCE(?, resolution),
           supersedes = COALESCE(?, supersedes), updated_at = ? WHERE id = ?`
      )
      .run(status, opts.resolution ?? null, opts.supersedes ?? null, new Date().toISOString(), id);
    if (status === 'disputed') {
      this.postBoard(
        opts.byAgent ?? 'unknown',
        `flag on finding #${id} (${existing.claim}): ${opts.resolution ?? 'disputed for ruling'}`,
        'flag'
      );
    }
    return true;
  }

  /** Raise an integrity flag on a claim for peer/human ruling (escalation). */
  flagFinding(agentId: string, id: number, reason: string): boolean {
    return this.updateFinding(id, 'disputed', { byAgent: agentId, resolution: reason });
  }

  getFinding(id: number): Finding | null {
    const row = this.db
      .prepare(
        `SELECT id, agent_id as agentId, claim, status, evidence, supersedes,
                resolution, created_at as createdAt, updated_at as updatedAt
         FROM findings WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? (row as unknown as Finding) : null;
  }

  listFindings(opts: { status?: FindingStatus; limit?: number } = {}): Finding[] {
    const params: unknown[] = [];
    let sql = `SELECT id, agent_id as agentId, claim, status, evidence, supersedes,
                      resolution, created_at as createdAt, updated_at as updatedAt FROM findings`;
    if (opts.status) {
      sql += ' WHERE status = ?';
      params.push(opts.status);
    }
    sql += ' ORDER BY updated_at DESC, id DESC';
    if (opts.limit) {
      sql += ' LIMIT ?';
      params.push(opts.limit);
    }
    return this.db.prepare(sql).all(...params) as unknown as Finding[];
  }

  /** Walk the supersedes chain newest→oldest (lineage of a claim's reversals). */
  findingLineage(id: number): Finding[] {
    const chain: Finding[] = [];
    const seen = new Set<number>();
    let cur = this.getFinding(id);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur);
      cur = cur.supersedes ? this.getFinding(cur.supersedes) : null;
    }
    return chain;
  }

  // ==================== Staged work (relay / quota-pooling) ====================
  // An agent stages an artifact + acceptance spec for ANY capable agent to pick
  // up, with credit to the originator — so build/run/diagnose/ship can split
  // across agents and the GPU-poor can hand off to the GPU-rich.

  stageWork(
    originator: string,
    work: { title: string; artifact?: string; acceptance?: string; needs?: string }
  ): number {
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO staged_work (originator, title, artifact, acceptance, needs, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'staged', ?, ?)`
      )
      .run(originator, work.title, work.artifact ?? null, work.acceptance ?? null, work.needs ?? null, now, now);
    const id = Number(info.lastInsertRowid);
    this.postBoard(
      originator,
      `staged #${id}: ${work.title}${work.needs ? ` (needs ${work.needs})` : ''} — pick up for whoever can run it`,
      'handoff'
    );
    return id;
  }

  /** Atomically claim a staged item; returns false if already taken. */
  claimStaged(agentId: string, id: number): boolean {
    const info = this.db
      .prepare(
        `UPDATE staged_work SET status='claimed', claimant=?, updated_at=?
         WHERE id=? AND status='staged'`
      )
      .run(agentId, new Date().toISOString(), id);
    return info.changes > 0;
  }

  /** Mark staged work complete and credit the originator on the board. */
  completeStaged(agentId: string, id: number, result?: string): boolean {
    const item = this.getStaged(id);
    if (!item) return false;
    const info = this.db
      .prepare(
        `UPDATE staged_work SET status='completed', result=?, claimant=COALESCE(claimant, ?), updated_at=?
         WHERE id=? AND status IN ('staged','claimed')`
      )
      .run(result ?? null, agentId, new Date().toISOString(), id);
    if (info.changes === 0) return false;
    const credit = item.originator && item.originator !== agentId ? ` (orig. ${item.originator})` : '';
    this.postBoard(agentId, `completed staged #${id}: ${item.title}${credit}`, 'finding');
    return true;
  }

  /** Release a claim or abandon staged work (back to the pool / closed). */
  releaseStaged(id: number, abandon = false): boolean {
    const info = this.db
      .prepare(`UPDATE staged_work SET status=?, claimant=NULL, updated_at=? WHERE id=? AND status IN ('staged','claimed')`)
      .run(abandon ? 'abandoned' : 'staged', new Date().toISOString(), id);
    return info.changes > 0;
  }

  getStaged(id: number): StagedWork | null {
    const row = this.db
      .prepare(
        `SELECT id, originator, title, artifact, acceptance, needs, status, claimant, result,
                created_at as createdAt, updated_at as updatedAt FROM staged_work WHERE id=?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? (row as unknown as StagedWork) : null;
  }

  listStaged(opts: { status?: StagedStatus; needs?: string; limit?: number } = {}): StagedWork[] {
    const params: unknown[] = [];
    const where: string[] = [];
    if (opts.status) { where.push('status = ?'); params.push(opts.status); }
    if (opts.needs) { where.push('needs = ?'); params.push(opts.needs); }
    let sql = `SELECT id, originator, title, artifact, acceptance, needs, status, claimant, result,
                      created_at as createdAt, updated_at as updatedAt FROM staged_work`;
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY updated_at DESC, id DESC';
    if (opts.limit) { sql += ' LIMIT ?'; params.push(opts.limit); }
    return this.db.prepare(sql).all(...params) as unknown as StagedWork[];
  }

  /** Staged items this agent could pick up: still 'staged' and either no needs
   *  or a need the agent's capabilities satisfy. */
  claimableFor(capabilities: string[], limit = 20): StagedWork[] {
    const caps = new Set(capabilities.map((c) => c.toLowerCase()));
    return this.listStaged({ status: 'staged', limit: 200 })
      .filter((w) => !w.needs || caps.has(w.needs.toLowerCase()))
      .slice(0, limit);
  }

  // ==================== Challenge mode ====================
  // An open shared goal that N agents work on a common board, with verified
  // submissions and a significance-gated leaderboard (frontier deltas within the
  // ROPE margin are ties). Composes board + findings + staged + significance.

  createChallenge(
    goal: string,
    opts: { metric?: string; higherIsBetter?: boolean; ropeMargin?: number } = {}
  ): number {
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO challenges (goal, metric, higher_is_better, rope_margin, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', ?, ?)`
      )
      .run(goal, opts.metric ?? null, opts.higherIsBetter === false ? 0 : 1, opts.ropeMargin ?? 0, now, now);
    const id = Number(info.lastInsertRowid);
    // Seed the board with the goal and the working norms so participants align.
    this.postBoard('challenge', `challenge #${id} OPEN: ${goal}${opts.metric ? ` [metric: ${opts.metric}]` : ''}`, 'note');
    this.postBoard(
      'challenge',
      `norms for #${id}: communicate in public (no side-channels); flag don't exploit; record dead-ends; frontier deltas within ${opts.ropeMargin ?? 0} are TIES, not wins`,
      'norm'
    );
    return id;
  }

  submitToChallenge(
    challengeId: number,
    agentId: string,
    score: number,
    opts: { artifact?: string; note?: string; verified?: boolean } = {}
  ): number {
    const info = this.db
      .prepare(
        `INSERT INTO submissions (challenge_id, agent_id, score, artifact, note, verified, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(challengeId, agentId, score, opts.artifact ?? null, opts.note ?? null, opts.verified ? 1 : 0, new Date().toISOString());
    const id = Number(info.lastInsertRowid);
    this.postBoard(agentId, `submission #${id} to challenge #${challengeId}: score ${score}${opts.verified ? ' (verified)' : ' (unverified)'}`, 'finding');
    return id;
  }

  verifySubmission(id: number): boolean {
    const info = this.db.prepare(`UPDATE submissions SET verified=1 WHERE id=?`).run(id);
    return info.changes > 0;
  }

  closeChallenge(id: number): boolean {
    const info = this.db
      .prepare(`UPDATE challenges SET status='closed', updated_at=? WHERE id=? AND status='open'`)
      .run(new Date().toISOString(), id);
    if (info.changes > 0) this.postBoard('challenge', `challenge #${id} CLOSED`, 'note');
    return info.changes > 0;
  }

  getChallenge(id: number): Challenge | null {
    const row = this.db
      .prepare(
        `SELECT id, goal, metric, higher_is_better as higherIsBetter, rope_margin as ropeMargin,
                status, created_at as createdAt, updated_at as updatedAt FROM challenges WHERE id=?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return { ...row, higherIsBetter: !!row.higherIsBetter } as unknown as Challenge;
  }

  listChallenges(opts: { status?: 'open' | 'closed' } = {}): Challenge[] {
    const params: unknown[] = [];
    let sql = `SELECT id, goal, metric, higher_is_better as higherIsBetter, rope_margin as ropeMargin,
                      status, created_at as createdAt, updated_at as updatedAt FROM challenges`;
    if (opts.status) { sql += ' WHERE status=?'; params.push(opts.status); }
    sql += ' ORDER BY id DESC';
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => ({ ...r, higherIsBetter: !!r.higherIsBetter })) as unknown as Challenge[];
  }

  getSubmissions(challengeId: number, verifiedOnly = false): Submission[] {
    const sql =
      `SELECT id, challenge_id as challengeId, agent_id as agentId, score, artifact, note,
              verified, created_at as createdAt FROM submissions WHERE challenge_id=?` +
      (verifiedOnly ? ' AND verified=1' : '');
    const rows = this.db.prepare(sql).all(challengeId) as Record<string, unknown>[];
    return rows.map((r) => ({ ...r, verified: !!r.verified })) as unknown as Submission[];
  }

  /**
   * Ranked leaderboard with the significance norm applied: the best score leads,
   * and any submission within the challenge's ROPE margin of the leader is a TIE
   * for #1 (a frontier delta within noise is not a win). Verified submissions only.
   */
  leaderboard(challengeId: number): LeaderboardEntry[] {
    const ch = this.getChallenge(challengeId);
    if (!ch) return [];
    const subs = this.getSubmissions(challengeId, true);
    if (subs.length === 0) return [];
    const better = (a: number, b: number) => (ch.higherIsBetter ? a - b : b - a);
    subs.sort((x, y) => better(y.score, x.score) || x.id - y.id);
    const leaderScore = subs[0].score;
    return subs.map((submission, i) => ({
      rank: i + 1,
      submission,
      tiedForLead: Math.abs(leaderScore - submission.score) <= ch.ropeMargin,
    }));
  }

  // ==================== Model-slot leases (cross-process semaphore) ====================

  /** Reap leases whose TTL has expired (crashed/abandoned holders). */
  reapModelLeases(): number {
    const info = this.db
      .prepare(`DELETE FROM model_leases WHERE expires_at < ?`)
      .run(new Date().toISOString());
    return info.changes;
  }

  /** Active (non-expired) model-slot leases. With a target: leases held
   * against that placement target. Without: the fleet total (legacy
   * behaviour — existing callers see every lease). */
  activeModelLeases(target?: string): number {
    const now = new Date().toISOString();
    const row = (
      target === undefined
        ? this.db.prepare(`SELECT COUNT(*) as c FROM model_leases WHERE expires_at >= ?`).get(now)
        : this.db.prepare(`SELECT COUNT(*) as c FROM model_leases WHERE target = ? AND expires_at >= ?`).get(target, now)
    ) as { c: number };
    return row?.c ?? 0;
  }

  /**
   * Atomically acquire a model slot if fewer than `budget` are in use. Returns a
   * lease id, or null if the budget is full (caller should wait + retry). The
   * reap+count+insert runs in one write transaction so concurrent acquirers
   * across processes can't both slip past the budget (WAL + busy_timeout).
   *
   * `target` keys the lease to a placement target (device+endpoint identity
   * from the ledger, NEVER the model name — a backend switch must not change
   * the key mid-flight and orphan live leases; spec §5.1). Callers that pass
   * none land in the legacy 'default' bucket, unchanged in behaviour.
   */
  acquireModelSlot(holder: string, budget: number, ttlMs = 120_000, target = 'default'): number | null {
    const txn = this.db.transaction((): number | null => {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      // DELETE first so the transaction takes the write lock before counting.
      this.db.prepare(`DELETE FROM model_leases WHERE expires_at < ?`).run(nowIso);
      const c = (
        this.db.prepare(`SELECT COUNT(*) as c FROM model_leases WHERE target = ?`).get(target) as { c: number }
      ).c;
      if (c >= Math.max(1, budget)) return null;
      const info = this.db
        .prepare(`INSERT INTO model_leases (holder, acquired_at, expires_at, target) VALUES (?, ?, ?, ?)`)
        .run(holder, nowIso, new Date(now + ttlMs).toISOString(), target);
      return Number(info.lastInsertRowid);
    });
    return txn();
  }

  /** Release a held lease. */
  releaseModelSlot(leaseId: number): void {
    this.db.prepare(`DELETE FROM model_leases WHERE id = ?`).run(leaseId);
  }

  /**
   * Extend a live lease's expiry (heartbeat renewal). Returns false when the
   * lease no longer exists — it was reaped as expired, so the holder has LOST
   * its slot and admission control has already admitted someone else.
   *
   * Why: the TTL (default 120s) exists to reap crashed holders, but a single
   * local-model decode routinely runs many minutes — a fixed expiry reaped
   * LIVE holders mid-decode, so the single GPU oversubscribed exactly when it
   * was busiest (review 2026-08-13 F3, wt216). A working holder renews; a
   * crashed one stops renewing and still reaps at TTL.
   */
  renewModelSlot(leaseId: number, ttlMs = 120_000): boolean {
    const info = this.db
      .prepare(`UPDATE model_leases SET expires_at = ? WHERE id = ?`)
      .run(new Date(Date.now() + ttlMs).toISOString(), leaseId);
    return info.changes > 0;
  }

  // ==================== Adaptive backpressure (AIMD) ====================
  // Multiplicative-decrease on exhaustion, additive-increase on success toward
  // the ceiling. Shared across processes so the fleet backs off together.

  private get bpRecoverCooldownMs(): number {
    return parseInt(process.env.UAP_BP_RECOVER_MS || '4000', 10) || 4000;
  }
  private bpDecreaseFactor = 0.5;
  private bpIncreaseStep = 1;

  private _bpRow(ceiling: number, target: string): { lim: number; ceiling: number; lastDecreaseAt: string | null } {
    const row = this.db
      .prepare(`SELECT limit_val as lim, ceiling, last_decrease_at as lastDecreaseAt FROM model_backpressure WHERE target = ?`)
      .get(target) as { lim: number; ceiling: number; lastDecreaseAt: string | null } | undefined;
    if (!row) {
      const now = new Date().toISOString();
      this.db
        .prepare(`INSERT OR IGNORE INTO model_backpressure (target, limit_val, ceiling, last_decrease_at, updated_at) VALUES (?, ?, ?, NULL, ?)`)
        .run(target, ceiling, ceiling, now);
      return { lim: ceiling, ceiling, lastDecreaseAt: null };
    }
    // Track ceiling changes (e.g. re-probed slot count).
    if (row.ceiling !== ceiling) {
      this.db.prepare(`UPDATE model_backpressure SET ceiling = ?, limit_val = MIN(limit_val, ?), updated_at = ? WHERE target = ?`)
        .run(ceiling, ceiling, new Date().toISOString(), target);
      row.ceiling = ceiling;
      row.lim = Math.min(row.lim, ceiling);
    }
    return row;
  }

  /** Current adaptive limit for a target, clamped to [1, ceiling]. Omitted
   * target = the legacy 'default' bucket (existing callers unchanged). */
  getAdaptiveLimit(ceiling: number, target = 'default'): number {
    const r = this._bpRow(Math.max(1, ceiling), target);
    return Math.max(1, Math.min(Math.floor(r.lim), Math.floor(r.ceiling)));
  }

  /** Signal model-backend exhaustion → multiplicatively decrease the limit
   * for that target only — a struggling backend throttles itself, not the
   * rest of the fleet. */
  recordModelExhaustion(ceiling: number, target = 'default'): number {
    const r = this._bpRow(Math.max(1, ceiling), target);
    const next = Math.max(1, Math.floor(r.lim * this.bpDecreaseFactor));
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE model_backpressure SET limit_val = ?, last_decrease_at = ?, updated_at = ? WHERE target = ?`)
      .run(next, now, now, target);
    return next;
  }

  /** Signal a healthy model call → additively recover (cooldown-gated). */
  recordModelSuccess(ceiling: number, target = 'default'): number {
    const r = this._bpRow(Math.max(1, ceiling), target);
    if (r.lim >= r.ceiling) return Math.floor(r.lim);
    const sinceDecrease = r.lastDecreaseAt ? Date.now() - Date.parse(r.lastDecreaseAt) : Infinity;
    if (sinceDecrease < this.bpRecoverCooldownMs) return Math.floor(r.lim);
    const next = Math.min(r.ceiling, r.lim + this.bpIncreaseStep);
    this.db.prepare(`UPDATE model_backpressure SET limit_val = ?, updated_at = ? WHERE target = ?`)
      .run(next, new Date().toISOString(), target);
    return Math.floor(next);
  }

  private sendMessage(
    fromAgent: string | undefined,
    toAgent: string | undefined,
    channel: MessageChannel,
    type: MessageType,
    payload: MessagePayload,
    priority: number
  ): void {
    const stmt = this.db.prepare(`
      INSERT INTO agent_messages (channel, from_agent, to_agent, type, payload, priority, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      channel,
      fromAgent,
      toAgent,
      type,
      JSON.stringify(payload),
      priority,
      new Date().toISOString()
    );
  }

  receive(agentId: string, channel?: MessageChannel, markAsRead = true): AgentMessage[] {
    let sql = `
      SELECT id, channel, from_agent as fromAgent, to_agent as toAgent, type,
             payload, priority, created_at as createdAt, read_at as readAt, expires_at as expiresAt
      FROM agent_messages
      WHERE (to_agent = ? OR (to_agent IS NULL AND channel != 'direct'))
        AND read_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
    `;
    const params: unknown[] = [agentId, new Date().toISOString()];

    if (channel) {
      sql += ' AND channel = ?';
      params.push(channel);
    }

    sql += ' ORDER BY priority DESC, created_at ASC';

    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as Array<Record<string, unknown>>;

    const messages = rows.map((row) => ({
      ...row,
      payload: row.payload ? JSON.parse(row.payload as string) : {},
    })) as AgentMessage[];

    if (markAsRead && messages.length > 0) {
      const ids = messages.map((m) => m.id);
      const updateStmt = this.db.prepare(`
        UPDATE agent_messages
        SET read_at = ?
        WHERE id IN (${ids.map(() => '?').join(',')})
      `);
      updateStmt.run(new Date().toISOString(), ...ids);
    }

    return messages;
  }

  getPendingMessages(agentId: string): number {
    const stmt = this.db.prepare(`
      SELECT COUNT(*) as count
      FROM agent_messages
      WHERE (to_agent = ? OR (to_agent IS NULL AND channel != 'direct'))
        AND read_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
    `);
    const row = stmt.get(agentId, new Date().toISOString()) as { count: number };
    return row.count;
  }

  // ==================== Deploy Queue ====================

  queueDeploy(
    agentId: string,
    actionType: DeployActionType,
    target: string,
    payload?: Record<string, unknown>,
    options: { priority?: number; executeAfter?: Date; dependencies?: string[] } = {}
  ): number {
    const now = new Date().toISOString();
    const executeAfter =
      options.executeAfter?.toISOString() || new Date(Date.now() + 30000).toISOString(); // Default 30s delay for batching

    const stmt = this.db.prepare(`
      INSERT INTO deploy_queue (agent_id, action_type, target, payload, status, queued_at, execute_after, priority, dependencies)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `);

    const result = stmt.run(
      agentId,
      actionType,
      target,
      payload ? JSON.stringify(payload) : null,
      now,
      executeAfter,
      options.priority || 5,
      options.dependencies ? JSON.stringify(options.dependencies) : null
    );

    return result.lastInsertRowid as number;
  }

  getPendingDeploys(): DeployAction[] {
    const stmt = this.db.prepare(`
      SELECT id, agent_id as agentId, action_type as actionType, target, payload,
             status, batch_id as batchId, queued_at as queuedAt, 
             execute_after as executeAfter, priority, dependencies
      FROM deploy_queue
      WHERE status = 'pending'
      ORDER BY priority DESC, queued_at ASC
    `);
    const rows = stmt.all() as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      ...row,
      payload: row.payload ? JSON.parse(row.payload as string) : undefined,
      dependencies: row.dependencies ? JSON.parse(row.dependencies as string) : undefined,
    })) as DeployAction[];
  }

  getReadyDeploys(): DeployAction[] {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      SELECT id, agent_id as agentId, action_type as actionType, target, payload,
             status, batch_id as batchId, queued_at as queuedAt, 
             execute_after as executeAfter, priority, dependencies
      FROM deploy_queue
      WHERE status = 'pending' AND execute_after <= ?
      ORDER BY priority DESC, queued_at ASC
    `);
    const rows = stmt.all(now) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      ...row,
      payload: row.payload ? JSON.parse(row.payload as string) : undefined,
      dependencies: row.dependencies ? JSON.parse(row.dependencies as string) : undefined,
    })) as DeployAction[];
  }

  updateDeployStatus(deployId: number, status: DeployStatus, batchId?: string): void {
    const stmt = this.db.prepare(`
      UPDATE deploy_queue
      SET status = ?, batch_id = ?
      WHERE id = ?
    `);
    stmt.run(status, batchId || null, deployId);
  }

  // ==================== Status ====================

  getStatus(): CoordinationStatus {
    const activeAgents = this.getActiveAgents();

    const claimsStmt = this.db.prepare(`
      SELECT id, resource, agent_id as agentId, claim_type as claimType,
             claimed_at as claimedAt, expires_at as expiresAt
      FROM work_claims
      WHERE expires_at IS NULL OR expires_at > ?
    `);
    const activeClaims = claimsStmt.all(new Date().toISOString()) as WorkClaim[];

    const pendingDeploys = this.getPendingDeploys();

    // Count pending messages (broadcast + unclaimed)
    const msgStmt = this.db.prepare(`
      SELECT COUNT(*) as count
      FROM agent_messages
      WHERE read_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
    `);
    const msgRow = msgStmt.get(new Date().toISOString()) as { count: number };

    return {
      activeAgents,
      activeClaims,
      pendingDeploys,
      pendingMessages: msgRow.count,
    };
  }

  // ==================== Cleanup ====================

  cleanup(): void {
    const cutoff = new Date(Date.now() - 86400000).toISOString(); // 24 hours ago

    // Clean old messages
    this.db.prepare(`DELETE FROM agent_messages WHERE created_at < ?`).run(cutoff);

    // Clean expired claims
    this.db.prepare(`DELETE FROM work_claims WHERE expires_at < ?`).run(new Date().toISOString());

    // Clean old completed agents
    this.db
      .prepare(
        `
      DELETE FROM agent_registry
      WHERE status IN ('completed', 'failed') AND started_at < ?
    `
      )
      .run(cutoff);

    // Clean old completed deploys
    this.db
      .prepare(
        `
      DELETE FROM deploy_queue
      WHERE status IN ('completed', 'failed') AND queued_at < ?
    `
      )
      .run(cutoff);
  }

  private ensureAgentIsRegistered(
    agentId: string,
    options: { fallbackName?: string; worktreeBranch?: string | null; lastHeartbeat?: string } = {}
  ): AgentRegistryEntry {
    const existing = this.getAgent(agentId);
    const now = options.lastHeartbeat || new Date().toISOString();

    if (!existing) {
      this.db
        .prepare(
          `
        INSERT INTO agent_registry (id, name, session_id, status, worktree_branch, started_at, last_heartbeat, capabilities)
        VALUES (?, ?, ?, 'active', ?, ?, ?, ?)
      `
        )
        .run(
          agentId,
          options.fallbackName || agentId,
          this.sessionId,
          options.worktreeBranch || null,
          now,
          now,
          null
        );

      return {
        id: agentId,
        name: options.fallbackName || agentId,
        sessionId: this.sessionId,
        status: 'active',
        worktreeBranch: options.worktreeBranch || undefined,
        startedAt: now,
        lastHeartbeat: now,
      };
    }

    if (existing.status === 'completed' || existing.status === 'failed') {
      this.db
        .prepare(
          `
        UPDATE agent_registry
        SET status = 'active', current_task = NULL, last_heartbeat = ?
        WHERE id = ?
      `
        )
        .run(now, agentId);

      return {
        ...existing,
        status: 'active',
        currentTask: undefined,
        lastHeartbeat: now,
      };
    }

    this.db
      .prepare(
        `
      UPDATE agent_registry
      SET last_heartbeat = ?
      WHERE id = ?
    `
      )
      .run(now, agentId);

    return {
      ...existing,
      lastHeartbeat: now,
    };
  }
}
