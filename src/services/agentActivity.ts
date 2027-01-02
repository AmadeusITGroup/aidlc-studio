/**
 * Pure logic for the Agent Office view. No `vscode` imports so it is unit-testable.
 * Read-only: turns the framework's own files into a renderable "who is doing what" snapshot.
 *
 * Sources (all written by the AI-DLC framework, never by this extension):
 *  - `<record>/audit/*.md`      audit shards, "\n---\n"-separated blocks with **Field**: value lines
 *  - `<record>/aidlc-state.md`  stage checkboxes: `- [m] <slug> — EXECUTE|SKIP`
 *                               m: ' ' pending, '-' in progress, '?' awaiting approval, 'R' revising, 'x' done, 'S' skipped
 *  - `<engine>/tools/data/stage-graph.json`  stage order, lead_agent and support_agents per stage
 *
 * How the framework signals activity (observed in real records):
 *  - STAGE_STARTED (Stage, Agent)                  lead agent picks up a stage
 *  - DECISION_RECORDED (Stage, Decision, Options)  the agent asked the human a question and is waiting
 *  - HUMAN_TURN / QUESTION_ANSWERED / SUMMARY_CONFIRMATION_RECORDED   the human replied
 *  - ARTIFACT_CREATED / ARTIFACT_UPDATED (File, Context "phase > stage > file")   agent writing
 *  - SENSOR_FIRED / SENSOR_PASSED / SENSOR_FAILED (Stage slug, Sensor ID, Findings count)   checks
 *  - REVIEW_REQUESTED / REVIEW_COMPLETED (Stage, Reviewer, Verdict)   reviewer agent dispatched / verdict
 *  - STAGE_AWAITING_APPROVAL, then GATE_APPROVED / GATE_REJECTED       approval gate
 *  - SUBAGENT_COMPLETED (Agent Type, Message)      a dispatched subagent finished (harness-dependent)
 */

export interface AuditEvent {
  key: string;
  idx: number;
  ts: string;
  type: string;
  stage?: string;
  agent?: string;
  agentType?: string;
  reviewer?: string;
  verdict?: string;
  message?: string;
  decision?: string;
  options?: string;
  details?: string;
  file?: string;
  sensorId?: string;
  findings?: string;
  actor?: string;
  iteration?: string;
}

export interface StageDef {
  slug: string;
  number: string;
  name: string;
  phase: string;
  lead_agent: string;
  support_agents?: string[];
}

export type StageMark = ' ' | '-' | '?' | 'R' | 'x' | 'S';

export interface StateStage {
  slug: string;
  mark: StageMark;
  plan?: 'EXECUTE' | 'SKIP';
}

export interface StateInfo {
  stages: StateStage[];
  activeAgent?: string;
}

export type AgentState = 'idle' | 'active' | 'support' | 'meeting' | 'human';

export interface AgentView {
  id: string;
  name: string;
  color: string;
  state: AgentState;
  bubble?: string;
  verdict?: 'READY' | 'NOT-READY';
  /** Plain-language explanation shown as a tooltip and name-tag suffix. */
  note?: string;
}

export interface FeedItem {
  key: string;
  ts: string;
  type: string;
  title: string;
  sub: string;
  color: string;
  agentId?: string;
  message?: string;
}

export type StageStatus = 'pending' | 'active' | 'awaiting-approval' | 'revising' | 'completed' | 'skipped';

export interface StageView {
  slug: string;
  name: string;
  status: StageStatus;
}

export interface WaitingOnHuman {
  kind: 'approval' | 'question';
  stage: string;
  stageName: string;
  text: string;
  options: string[];
  since: string | null;
}

export interface AgentSnapshot {
  phase: string;
  currentStage: string | null;
  currentStageName: string | null;
  startedAt: string | null;
  lastActivityAt: string | null;
  completed: boolean;
  stages: StageView[];
  agents: AgentView[];
  waiting: WaitingOnHuman | null;
  feed: FeedItem[];
}

export const CONDUCTOR = 'conductor';

const KNOWN_COLORS: Record<string, string> = {
  conductor: '#9aa4b8',
  product: '#f28c6b',
  design: '#c58cf2',
  architect: '#6ea8fe',
  developer: '#4cc38a',
  quality: '#f2b84b',
  devsecops: '#ef6b6b',
  delivery: '#4cc3c3',
  operations: '#8fa3f2',
  compliance: '#d98fb0',
  platform: '#7fc7a0',
  'aws-platform': '#7fc7a0',
  'pipeline-deploy': '#e0a06b',
  'product-lead': '#e59a8a',
  'architecture-reviewer': '#8fb4ff',
  composer: '#b59cf2',
};
const PALETTE = ['#6ea8fe', '#4cc38a', '#f2b84b', '#ef6b6b', '#c58cf2', '#4cc3c3', '#f28c6b', '#8fa3f2'];

const OK = '#4cc38a';
const BAD = '#ef6b6b';
const WARN = '#f2b84b';
const INFO = '#6ea8fe';
const DIM = '#8b90a0';

const MAX_FEED = 80;

/** `aidlc-developer-agent` -> `developer`; the framework's `orchestrator` / `aidlc` -> `conductor`. */
export function normalizeAgentId(raw: string | undefined | null): string {
  if (!raw) { return ''; }
  const id = raw.trim().toLowerCase().replace(/^aidlc-/, '').replace(/-agent$/, '');
  if (id === 'orchestrator' || id === 'aidlc' || id === 'conductor') { return CONDUCTOR; }
  return id;
}

const DISPLAY_NAMES: Record<string, string> = {
  devsecops: 'DevSecOps',
  'aws-platform': 'AWS Platform',
};

export function agentDisplayName(id: string): string {
  if (DISPLAY_NAMES[id]) { return DISPLAY_NAMES[id]; }
  return id.split('-').filter(Boolean).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
}

export function agentColor(id: string): string {
  const known = KNOWN_COLORS[id];
  if (known) { return known; }
  let h = 0;
  for (let i = 0; i < id.length; i++) { h = (h * 31 + id.charCodeAt(i)) >>> 0; }
  return PALETTE[h % PALETTE.length];
}

function field(block: string, name: string): string | undefined {
  const m = block.match(new RegExp(`^\\*\\*${name}\\*\\*:[ \\t]*(.*)$`, 'm'));
  if (!m) { return undefined; }
  const v = m[1].trim();
  return v.length ? v : undefined;
}

function baseName(p: string | undefined): string | undefined {
  if (!p) { return undefined; }
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || undefined;
}

/** Parses audit shard text into events, oldest first (ties keep file order, like the framework). */
export function parseAuditEvents(text: string): AuditEvent[] {
  const events: AuditEvent[] = [];
  const blocks = text.replace(/\r\n/g, '\n').split(/\n---\n/);
  blocks.forEach((block, pos) => {
    const ts = field(block, 'Timestamp');
    const type = field(block, 'Event');
    if (!ts || !type) { return; }
    let stage = field(block, 'Stage') ?? field(block, 'Stage slug');
    const context = field(block, 'Context');
    if (!stage && context) {
      // "inception > requirements-analysis > file.md"
      const parts = context.split('>').map((s) => s.trim());
      if (parts.length >= 2) { stage = parts[1]; }
    }
    const e: AuditEvent = {
      key: '', idx: pos, ts, type, stage,
      agent: field(block, 'Agent'),
      agentType: field(block, 'Agent Type'),
      reviewer: field(block, 'Reviewer'),
      verdict: field(block, 'Verdict'),
      message: field(block, 'Message'),
      decision: field(block, 'Decision'),
      options: field(block, 'Options'),
      details: field(block, 'Details') ?? field(block, 'User Input'),
      file: baseName(field(block, 'File') ?? field(block, 'Output path')),
      sensorId: field(block, 'Sensor ID'),
      findings: field(block, 'Findings count'),
      actor: field(block, 'Actor'),
      iteration: field(block, 'Iteration'),
    };
    e.key = [ts, type, stage ?? '', e.agentType ?? e.reviewer ?? '', e.verdict ?? '', e.decision ?? '', e.file ?? '', e.sensorId ?? '', e.message ?? ''].join('|');
    events.push(e);
  });
  events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.idx - b.idx));
  events.forEach((e, i) => { e.idx = i; });
  return events;
}

/** Parses the stage checkboxes and the Active Agent field from `aidlc-state.md`. */
export function parseStateFile(text: string): StateInfo {
  const stages: StateStage[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let activeAgent: string | undefined;
  for (const line of lines) {
    const m = line.match(/^- \[([ xSR?-])\] ([a-z0-9][a-z0-9-]*)\b(.*)$/i);
    if (m) {
      const rest = m[3];
      const plan = /\bSKIP\b/.test(rest) ? 'SKIP' : /\bEXECUTE\b/.test(rest) ? 'EXECUTE' : undefined;
      stages.push({ slug: m[2], mark: m[1] as StageMark, plan });
      continue;
    }
    const a = line.match(/^- \*\*Active Agent\*\*:\s*(.*)$/);
    if (a && a[1].trim()) { activeAgent = a[1].trim(); }
  }
  return { stages, activeAgent };
}

function markToStatus(mark: StageMark | undefined, plan: StateStage['plan']): StageStatus {
  switch (mark) {
    case '-': return 'active';
    case '?': return 'awaiting-approval';
    case 'R': return 'revising';
    case 'x': return 'completed';
    case 'S': return 'skipped';
    default: return plan === 'SKIP' ? 'skipped' : 'pending';
  }
}

/** Events that say the human has responded to an open question. */
const HUMAN_REPLY = new Set(['HUMAN_TURN', 'QUESTION_ANSWERED', 'SUMMARY_CONFIRMATION_RECORDED', 'GATE_APPROVED', 'GATE_REJECTED']);

function feedItem(e: AuditEvent, nameOf: (slug?: string) => string): FeedItem | null {
  const stage = e.stage ? nameOf(e.stage) : '';
  const agent = normalizeAgentId(e.agentType ?? e.reviewer ?? e.agent);
  const who = agent ? agentDisplayName(agent) : '';
  const join = (...p: (string | undefined)[]): string => p.filter(Boolean).join(' \u00b7 ');
  const base = { key: e.key, ts: e.ts, type: e.type, agentId: agent || undefined };
  switch (e.type) {
    case 'WORKFLOW_STARTED': return { ...base, title: 'Workflow started', sub: '', color: INFO };
    case 'WORKFLOW_COMPLETED': return { ...base, title: 'Workflow completed', sub: '', color: OK };
    case 'WORKFLOW_PARKED': return { ...base, title: 'Workflow parked', sub: stage, color: DIM };
    case 'WORKFLOW_UNPARKED': return { ...base, title: 'Workflow resumed', sub: stage, color: INFO };
    case 'PHASE_STARTED': return { ...base, title: 'Phase started', sub: '', color: INFO };
    case 'STAGE_STARTED': return { ...base, title: `Started ${stage}`, sub: who, color: INFO };
    case 'STAGE_AWAITING_APPROVAL': return { ...base, title: 'Waiting for your approval', sub: stage, color: WARN };
    case 'STAGE_REVISING': return { ...base, title: `Revising ${stage}`, sub: '', color: WARN };
    case 'STAGE_COMPLETED': return { ...base, title: `Completed ${stage}`, sub: '', color: OK };
    case 'STAGE_SKIPPED': return { ...base, title: `Skipped ${stage}`, sub: '', color: DIM };
    case 'STAGE_JUMPED': return { ...base, title: 'Jumped stage', sub: stage, color: DIM };
    // The framework only records GATE_APPROVED after a human turn; Actor is the human's git name.
    case 'GATE_APPROVED': return { ...base, agentId: undefined, title: `You approved ${stage}`, sub: e.actor ? `approved by ${e.actor}` : 'human approval gate', color: OK };
    case 'GATE_REJECTED': return { ...base, title: `You requested changes`, sub: stage, color: BAD, message: e.details };
    case 'DECISION_RECORDED': return { ...base, title: 'Asked you a question', sub: stage, color: WARN, message: e.decision };
    case 'QUESTION_ANSWERED': return { ...base, title: 'You answered', sub: stage, color: OK, message: e.details };
    case 'SUMMARY_CONFIRMATION_RECORDED': return { ...base, title: 'You confirmed the summary', sub: stage, color: OK };
    case 'REVIEW_REQUESTED': return { ...base, title: `${who || 'Reviewer'} started reviewing`, sub: join(stage, e.iteration ? `round ${e.iteration}` : undefined), color: INFO };
    case 'REVIEW_COMPLETED': return {
      ...base,
      title: `${who || 'Reviewer'} review: ${e.verdict ?? 'done'}`,
      sub: join(stage, e.iteration ? `round ${e.iteration}` : undefined),
      color: e.verdict === 'READY' ? OK : e.verdict === 'NOT-READY' ? BAD : INFO,
      message: e.verdict === 'READY' ? 'Agent review passed. Your approval is still needed.'
        : e.verdict === 'NOT-READY' ? 'Agent review found issues. The lead agent will revise.' : undefined,
    };
    case 'SUBAGENT_COMPLETED': return { ...base, title: `${who || 'Subagent'} finished`, sub: stage, color: INFO, message: e.message };
    case 'ARTIFACT_CREATED': return { ...base, title: `Created ${e.file ?? 'file'}`, sub: stage, color: DIM };
    case 'ARTIFACT_UPDATED': return { ...base, title: `Updated ${e.file ?? 'file'}`, sub: stage, color: DIM };
    case 'SENSOR_FAILED': return { ...base, title: `Check failed: ${e.sensorId ?? 'sensor'}`, sub: join(stage, e.findings ? `${e.findings} findings` : undefined), color: WARN };
    case 'SENSOR_PASSED': return { ...base, title: `Check passed: ${e.sensorId ?? 'sensor'}`, sub: stage, color: OK };
    case 'BOLT_STARTED': return { ...base, title: 'Bolt started', sub: stage, color: INFO };
    case 'BOLT_COMPLETED': return { ...base, title: 'Bolt completed', sub: stage, color: OK };
    case 'BOLT_FAILED': return { ...base, title: 'Bolt failed', sub: stage, color: BAD };
    case 'UNIT_STARTED': return { ...base, title: 'Unit started', sub: stage, color: INFO };
    case 'UNIT_COMPLETED': return { ...base, title: 'Unit completed', sub: stage, color: OK };
    case 'SWARM_STARTED': return { ...base, title: 'Swarm started', sub: stage, color: INFO };
    case 'SWARM_COMPLETED': return { ...base, title: 'Swarm completed', sub: stage, color: OK };
    case 'ERROR_LOGGED': return { ...base, title: 'Error logged', sub: stage, color: BAD, message: e.details };
    default: return null;
  }
}

/**
 * Builds the renderable snapshot. The state file is authoritative for stage status
 * (including the approval gate); the audit trail supplies what is happening inside the stage.
 */
export function deriveSnapshot(events: AuditEvent[], graph: StageDef[], state: StateInfo): AgentSnapshot {
  const stateBySlug = new Map(state.stages.map((s) => [s.slug, s]));
  const defs = [...graph].sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));
  // Stages known to the state file but missing from the graph still get a row.
  for (const s of state.stages) {
    if (!defs.some((d) => d.slug === s.slug)) {
      defs.push({ slug: s.slug, number: '99', name: agentDisplayName(s.slug), phase: '', lead_agent: '' });
    }
  }
  const defOf = (slug?: string): StageDef | undefined => defs.find((d) => d.slug === slug);
  const nameOf = (slug?: string): string => defOf(slug)?.name ?? (slug ? agentDisplayName(slug) : '');
  const statusOf = (slug: string): StageStatus => {
    const s = stateBySlug.get(slug);
    return markToStatus(s?.mark, s?.plan);
  };
  const planned = defs.filter((d) => {
    if (!state.stages.length) { return true; }
    const s = stateBySlug.get(d.slug);
    return !!s && statusOf(d.slug) !== 'skipped';
  });

  // ---- current stage: state file first, audit trail as fallback
  let current = planned.find((d) => ['active', 'awaiting-approval', 'revising'].includes(statusOf(d.slug)));
  if (!current) {
    const lastStart = [...events].reverse().find((e) => e.type === 'STAGE_STARTED' && e.stage);
    const closed = lastStart && events.some((e) => e.idx > lastStart.idx && e.stage === lastStart.stage &&
      (e.type === 'STAGE_COMPLETED' || e.type === 'STAGE_SKIPPED'));
    // The state file is authoritative: never resurrect a stage it already marks done or skipped.
    const settled = lastStart?.stage && stateBySlug.has(lastStart.stage) &&
      ['completed', 'skipped', 'pending'].includes(statusOf(lastStart.stage));
    if (lastStart && !closed && !settled) { current = defOf(lastStart.stage); }
  }
  const completed = !current && events.some((e) => e.type === 'WORKFLOW_COMPLETED');

  // ---- roster: conductor + lead/support agents of planned stages + agents seen in the trail
  const order: string[] = [CONDUCTOR];
  const add = (raw?: string): void => {
    const id = normalizeAgentId(raw);
    if (id && id !== 'unknown' && !order.includes(id)) { order.push(id); }
  };
  for (const d of planned) {
    add(d.lead_agent);
    (d.support_agents ?? []).forEach(add);
  }
  for (const e of events) {
    if (e.type === 'REVIEW_REQUESTED' || e.type === 'REVIEW_COMPLETED') { add(e.reviewer); }
    if (e.type === 'SUBAGENT_COMPLETED') { add(e.agentType); }
    if (e.type === 'STAGE_STARTED') { add(e.agent); }
  }
  const agents = new Map<string, AgentView>();
  for (const id of order) {
    agents.set(id, { id, name: id === CONDUCTOR ? 'Conductor' : agentDisplayName(id), color: agentColor(id), state: 'idle' });
  }

  let waiting: WaitingOnHuman | null = null;

  if (current) {
    const cur = current;
    const status = statusOf(cur.slug);
    // Events of the current attempt at this stage: everything after its latest STAGE_STARTED.
    const startIdx = [...events].reverse().find((e) => e.type === 'STAGE_STARTED' && e.stage === cur.slug)?.idx ?? -1;
    const after = events.filter((e) => e.idx > startIdx);
    const mine = after.filter((e) => e.stage === cur.slug);
    const startEv = startIdx >= 0 ? events[startIdx] : undefined;
    const leadId = normalizeAgentId(startEv?.agent ?? cur.lead_agent) || CONDUCTOR;
    if (!agents.has(leadId)) {
      agents.set(leadId, { id: leadId, name: agentDisplayName(leadId), color: agentColor(leadId), state: 'idle' });
    }
    const lead = agents.get(leadId)!;
    const last = (types: string[]): AuditEvent | undefined => [...mine].reverse().find((e) => types.includes(e.type));

    // Open question: a DECISION_RECORDED with no human reply (or newer decision / gate) after it.
    const decision = last(['DECISION_RECORDED']);
    const answered = decision && after.some((e) => e.idx > decision.idx &&
      (HUMAN_REPLY.has(e.type) || (e.stage === cur.slug && ['DECISION_RECORDED', 'STAGE_AWAITING_APPROVAL', 'STAGE_COMPLETED'].includes(e.type))));

    const req = last(['REVIEW_REQUESTED']);
    const rev = last(['REVIEW_COMPLETED']);
    const reviewPending = !!req && (!rev || rev.idx < req.idx);
    const reviewerId = normalizeAgentId((reviewPending ? req : rev)?.reviewer);
    const reviewer = reviewerId && reviewerId !== leadId ? agents.get(reviewerId) : undefined;

    if (status === 'awaiting-approval') {
      const gateEv = last(['STAGE_AWAITING_APPROVAL']);
      waiting = { kind: 'approval', stage: cur.slug, stageName: cur.name, text: `Approve ${cur.name}?`, options: ['Approve', 'Request changes'], since: gateEv?.ts ?? null };
      lead.state = 'human';
      lead.bubble = 'Waiting for your approval';
    } else if (decision && !answered) {
      const rawOptions = decision.options ?? '';
      const split = rawOptions.split(',').map((s) => s.trim()).filter(Boolean);
      // Simple option lists become chips; compound ones ("FQ1: A,B; FQ2: ...") stay as text.
      const simple = split.length <= 6 && split.every((o) => o.length <= 40 && !/[:;]/.test(o));
      const text = decision.decision ?? 'The agent has a question for you';
      waiting = {
        kind: 'question', stage: cur.slug, stageName: cur.name,
        text: simple || !rawOptions ? text : `${text} (${rawOptions})`,
        options: simple ? split : [],
        since: decision.ts,
      };
      lead.state = 'human';
      lead.bubble = 'Waiting for your answer';
    } else if (reviewPending) {
      lead.state = 'meeting';
      lead.bubble = 'Waiting for review';
    } else {
      lead.state = 'active';
      lead.bubble = activityBubble(mine, cur, status);
    }

    if (reviewer) {
      if (reviewPending) {
        reviewer.state = 'meeting';
        reviewer.bubble = `Reviewing ${cur.name}`;
      } else if (rev && (rev.verdict === 'READY' || rev.verdict === 'NOT-READY')) {
        reviewer.verdict = rev.verdict;
        reviewer.note = rev.verdict === 'READY'
          ? `Reviewed ${cur.name}: READY (agent review passed, your approval is separate)`
          : `Reviewed ${cur.name}: NOT-READY (asked the lead to revise)`;
      }
    }

    if (lead.state === 'active') {
      for (const s of cur.support_agents ?? []) {
        const a = agents.get(normalizeAgentId(s));
        if (a && a.state === 'idle') { a.state = 'support'; }
      }
    }
  }

  // Conductor sits at its desk whenever no specialist agent is busy (it drives the workflow).
  const conductor = agents.get(CONDUCTOR)!;
  if (conductor.state === 'idle' && !completed && events.length) {
    const anyBusy = [...agents.values()].some((a) => a.state !== 'idle');
    if (!anyBusy) { conductor.state = 'active'; conductor.bubble = current ? `Preparing ${current.name}` : 'Between stages'; }
  }

  const feed: FeedItem[] = [];
  for (const e of events) {
    const item = feedItem(e, nameOf);
    if (item) { feed.push(item); }
  }

  const startEvent = events.find((e) => e.type === 'WORKFLOW_STARTED') ?? events[0];
  const lastEvent = events[events.length - 1];
  const lastDone = [...planned].reverse().find((d) => statusOf(d.slug) === 'completed');

  return {
    phase: current?.phase ?? lastDone?.phase ?? '',
    currentStage: current?.slug ?? null,
    currentStageName: current?.name ?? null,
    startedAt: startEvent?.ts ?? null,
    lastActivityAt: lastEvent?.ts ?? null,
    completed,
    stages: planned.map((d) => ({ slug: d.slug, name: d.name, status: statusOf(d.slug) })),
    agents: [...agents.values()],
    waiting,
    feed: feed.slice(-MAX_FEED),
  };
}

function activityBubble(mine: AuditEvent[], cur: StageDef, status: StageStatus): string {
  const lastEv = [...mine].reverse().find((e) => [
    'REVIEW_COMPLETED', 'SENSOR_FAILED', 'SENSOR_FIRED', 'SENSOR_PASSED', 'ARTIFACT_CREATED', 'ARTIFACT_UPDATED',
    'QUESTION_ANSWERED', 'SUMMARY_CONFIRMATION_RECORDED', 'GATE_REJECTED', 'STAGE_REVISING',
  ].includes(e.type));
  if (status === 'revising' && (!lastEv || lastEv.type === 'GATE_REJECTED' || lastEv.type === 'STAGE_REVISING')) {
    return 'Revising after your feedback';
  }
  switch (lastEv?.type) {
    case 'REVIEW_COMPLETED': return lastEv.verdict === 'NOT-READY' ? 'Fixing review findings' : 'Review passed, finishing up';
    case 'SENSOR_FAILED': return `Fixing ${lastEv.sensorId ?? 'check'} findings`;
    case 'SENSOR_FIRED': return 'Running checks';
    case 'SENSOR_PASSED': return 'Checks passing';
    case 'ARTIFACT_CREATED': return `Writing ${lastEv.file ?? 'a file'}`;
    case 'ARTIFACT_UPDATED': return `Editing ${lastEv.file ?? 'a file'}`;
    case 'QUESTION_ANSWERED':
    case 'SUMMARY_CONFIRMATION_RECORDED': return 'Working on your answer';
    case 'GATE_REJECTED':
    case 'STAGE_REVISING': return 'Revising after your feedback';
    default: return `Working on ${cur.name}`;
  }
}
