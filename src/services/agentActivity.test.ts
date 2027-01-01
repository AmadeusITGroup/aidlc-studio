import { describe, expect, it } from 'vitest';
import {
  agentColor, agentDisplayName, AuditEvent, deriveSnapshot, normalizeAgentId, parseAuditEvents, parseStateFile, StageDef,
} from './agentActivity';

// ---- fixtures shaped exactly like real framework output ----

const block = (ts: string, event: string, extra: Record<string, string> = {}): string =>
  `\n## ${event}\n**Timestamp**: ${ts}\n**Event**: ${event}\n` +
  Object.entries(extra).map(([k, v]) => `**${k}**: ${v}\n`).join('') + '\n---\n';

const GRAPH: StageDef[] = [
  { slug: 'workspace-scaffold', number: '0.1', name: 'Workspace Scaffold', phase: 'initialization', lead_agent: 'orchestrator', support_agents: [] },
  { slug: 'intent-capture', number: '1.1', name: 'Intent Capture & Framing', phase: 'ideation', lead_agent: 'aidlc-product-agent', support_agents: ['aidlc-architect-agent'] },
  { slug: 'market-research', number: '1.2', name: 'Market Research', phase: 'ideation', lead_agent: 'aidlc-product-agent', support_agents: [] },
  { slug: 'rough-mockups', number: '1.6', name: 'Rough Mockups', phase: 'ideation', lead_agent: 'aidlc-design-agent', support_agents: ['aidlc-product-agent'] },
  { slug: 'requirements-analysis', number: '2.3', name: 'Requirements Analysis', phase: 'inception', lead_agent: 'aidlc-product-agent', support_agents: [] },
  { slug: 'nfr-requirements', number: '3.2', name: 'NFR Requirements', phase: 'construction', lead_agent: 'aidlc-architect-agent', support_agents: ['aidlc-devsecops-agent'] },
];

const state = (marks: Record<string, string>): string => [
  '# AI-DLC State Tracking',
  '- **Active Agent**: aidlc-product-agent',
  '## Stage Progress',
  '<!-- Checkbox states: [ ] not started, [-] in progress, [?] awaiting approval -->',
  '### INITIALIZATION PHASE',
  `- [${marks['workspace-scaffold'] ?? 'x'}] workspace-scaffold \u2014 EXECUTE`,
  '### IDEATION PHASE',
  `- [${marks['intent-capture'] ?? ' '}] intent-capture \u2014 EXECUTE`,
  '- [ ] market-research \u2014 SKIP',
  '- [ ] rough-mockups \u2014 SKIP',
  '### INCEPTION PHASE',
  `- [${marks['requirements-analysis'] ?? ' '}] requirements-analysis \u2014 EXECUTE`,
  '### CONSTRUCTION PHASE',
  'Per unit: [TBD]',
  `- [${marks['nfr-requirements'] ?? ' '}] nfr-requirements \u2014 EXECUTE`,
].join('\r\n');

const START = block('2026-11-20T13:14:49Z', 'WORKFLOW_STARTED', { Scope: 'feature' }) +
  block('2026-11-20T13:15:00Z', 'STAGE_STARTED', { Stage: 'intent-capture', Agent: 'aidlc-product-agent' });

const snap = (audit: string, marks: Record<string, string>) =>
  deriveSnapshot(parseAuditEvents(audit), GRAPH, parseStateFile(state(marks)));

const agent = (s: ReturnType<typeof snap>, id: string) => s.agents.find((a) => a.id === id);

describe('ids, names, colors', () => {
  it('normalizes agent ids, mapping the orchestrator to the conductor', () => {
    expect(normalizeAgentId('aidlc-developer-agent')).toBe('developer');
    expect(normalizeAgentId('orchestrator')).toBe('conductor');
    expect(normalizeAgentId(undefined)).toBe('');
  });
  it('formats names and returns stable colors', () => {
    expect(agentDisplayName('pipeline-deploy')).toBe('Pipeline Deploy');
    expect(agentColor('developer')).toBe('#4cc38a');
    expect(agentColor('brand-new')).toBe(agentColor('brand-new'));
  });
});

describe('parseAuditEvents', () => {
  it('orders by timestamp, keeps file order on ties, and tolerates CRLF', () => {
    const text = (block('2026-11-20T14:32:45Z', 'GATE_APPROVED', { Stage: 'a' }) +
      block('2026-11-20T14:32:45Z', 'STAGE_COMPLETED', { Stage: 'a' }) +
      block('2026-11-20T10:00:00Z', 'WORKFLOW_STARTED')).replace(/\n/g, '\r\n');
    expect(parseAuditEvents(text).map((e) => e.type)).toEqual(['WORKFLOW_STARTED', 'GATE_APPROVED', 'STAGE_COMPLETED']);
    expect(parseAuditEvents(text)[1].stage).toBe('a');
  });
  it('takes the stage from "Stage slug" (sensors) and from "Context" (artifacts)', () => {
    const ev = parseAuditEvents(
      block('2026-11-20T13:36:01Z', 'SENSOR_FAILED', { 'Sensor ID': 'claim-sources', 'Stage slug': 'intent-capture', 'Findings count': '7' }) +
      block('2026-11-20T14:33:43Z', 'ARTIFACT_CREATED', { Tool: 'Write', File: '<project-dir>/aidlc/x/requirements-analysis-questions.md', Context: 'inception > requirements-analysis > requirements-analysis-questions.md' }));
    expect(ev[0]).toMatchObject({ stage: 'intent-capture', sensorId: 'claim-sources', findings: '7' });
    expect(ev[1]).toMatchObject({ stage: 'requirements-analysis', file: 'requirements-analysis-questions.md' });
  });
  it('ignores the file header and malformed blocks', () => {
    expect(parseAuditEvents('# AI-DLC Audit Log\n\n---\n**Event**: X\n---\n')).toEqual([]);
    expect(parseAuditEvents('')).toEqual([]);
  });
});

describe('parseStateFile', () => {
  it('reads marks and the EXECUTE/SKIP plan', () => {
    const s = parseStateFile(state({ 'intent-capture': '-' }));
    expect(s.activeAgent).toBe('aidlc-product-agent');
    expect(s.stages.find((x) => x.slug === 'intent-capture')).toEqual({ slug: 'intent-capture', mark: '-', plan: 'EXECUTE' });
    expect(s.stages.find((x) => x.slug === 'market-research')?.plan).toBe('SKIP');
    expect(s.stages.some((x) => x.slug === 'Per')).toBe(false);
  });
});

describe('deriveSnapshot: roster and progress', () => {
  it('only includes agents of planned (EXECUTE) stages, plus the conductor', () => {
    const s = snap(START, { 'intent-capture': '-' });
    expect(s.agents.map((a) => a.id)).toEqual(['conductor', 'product', 'architect', 'devsecops']);
    expect(agent(s, 'design')).toBeUndefined();
    expect(s.stages.map((x) => x.slug)).toEqual(['workspace-scaffold', 'intent-capture', 'requirements-analysis', 'nfr-requirements']);
    expect(s.currentStage).toBe('intent-capture');
  });

  it('adds reviewers that appear in the audit trail', () => {
    const s = snap(START + block('2026-11-20T13:33:30Z', 'REVIEW_REQUESTED', { Stage: 'intent-capture', Reviewer: 'aidlc-product-lead-agent' }), { 'intent-capture': '-' });
    expect(agent(s, 'product-lead')).toBeDefined();
  });
});

describe('deriveSnapshot: live activity', () => {
  it('shows the lead working, with support agents at their desks', () => {
    const s = snap(START, { 'intent-capture': '-' });
    expect(agent(s, 'product')).toMatchObject({ state: 'active', bubble: 'Working on Intent Capture & Framing' });
    expect(agent(s, 'architect')?.state).toBe('support');
    expect(s.waiting).toBeNull();
  });

  it('shows "waiting for your answer" after DECISION_RECORDED until the human replies', () => {
    const asked = START + block('2026-11-20T14:33:44Z', 'DECISION_RECORDED', {
      Stage: 'intent-capture', Decision: 'How would you like to answer the questions?', Options: "Guide me,I'll edit the file,Chat",
    });
    let s = snap(asked, { 'intent-capture': '-' });
    expect(s.waiting).toMatchObject({ kind: 'question', text: 'How would you like to answer the questions?', options: ['Guide me', "I'll edit the file", 'Chat'] });
    expect(agent(s, 'product')).toMatchObject({ state: 'human', bubble: 'Waiting for your answer' });
    expect(agent(s, 'architect')?.state).toBe('idle');

    s = snap(asked + block('2026-11-20T14:34:00Z', 'HUMAN_TURN', { Session: 'x' }), { 'intent-capture': '-' });
    expect(s.waiting).toBeNull();
    expect(agent(s, 'product')?.state).toBe('active');

    s = snap(asked + block('2026-11-20T14:34:00Z', 'QUESTION_ANSWERED', { Stage: 'intent-capture', Details: 'Guide me' }), { 'intent-capture': '-' });
    expect(agent(s, 'product')).toMatchObject({ state: 'active', bubble: 'Working on your answer' });
  });

  it('uses the state file [?] mark for the approval gate', () => {
    const audit = START + block('2026-11-20T13:36:01Z', 'STAGE_AWAITING_APPROVAL', { Stage: 'intent-capture' });
    const s = snap(audit, { 'intent-capture': '?' });
    expect(s.waiting).toMatchObject({ kind: 'approval', stage: 'intent-capture', since: '2026-11-20T13:36:01Z' });
    expect(agent(s, 'product')?.state).toBe('human');
    expect(s.stages.find((x) => x.slug === 'intent-capture')?.status).toBe('awaiting-approval');
    // A human typing during the gate does not close it; only the state file does.
    const s2 = snap(audit + block('2026-11-20T14:32:34Z', 'HUMAN_TURN'), { 'intent-capture': '?' });
    expect(s2.waiting?.kind).toBe('approval');
  });

  it('keeps compound option lists as text instead of chips', () => {
    const s = snap(START + block('2026-11-20T14:33:44Z', 'DECISION_RECORDED', { Stage: 'intent-capture', Decision: 'Follow-up', Options: 'FQ1: A,B,C,X; FQ2: A,B,C,X' }), { 'intent-capture': '-' });
    expect(s.waiting).toMatchObject({ text: 'Follow-up (FQ1: A,B,C,X; FQ2: A,B,C,X)', options: [] });
  });

  it('moves lead and reviewer to the meeting room while a review is pending, then shows the verdict', () => {
    const req = START + block('2026-11-20T13:33:30Z', 'REVIEW_REQUESTED', { Stage: 'intent-capture', Reviewer: 'aidlc-product-lead-agent', Iteration: '1' });
    let s = snap(req, { 'intent-capture': '-' });
    expect(agent(s, 'product-lead')).toMatchObject({ state: 'meeting', bubble: 'Reviewing Intent Capture & Framing' });
    expect(agent(s, 'product')).toMatchObject({ state: 'meeting', bubble: 'Waiting for review' });

    s = snap(req + block('2026-11-20T13:34:27Z', 'REVIEW_COMPLETED', { Stage: 'intent-capture', Reviewer: 'aidlc-product-lead-agent', Verdict: 'NOT-READY' }), { 'intent-capture': '-' });
    expect(agent(s, 'product-lead')).toMatchObject({ state: 'idle', verdict: 'NOT-READY' });
    expect(agent(s, 'product')).toMatchObject({ state: 'active', bubble: 'Fixing review findings' });
  });

  it('keeps the agent review and the human gate approval distinct', () => {
    const audit = START +
      block('2026-11-20T13:33:30Z', 'REVIEW_REQUESTED', { Stage: 'intent-capture', Reviewer: 'aidlc-product-lead-agent', Iteration: '1' }) +
      block('2026-11-20T13:34:27Z', 'REVIEW_COMPLETED', { Stage: 'intent-capture', Reviewer: 'aidlc-product-lead-agent', Iteration: '1', Verdict: 'READY' }) +
      block('2026-11-20T13:36:01Z', 'STAGE_AWAITING_APPROVAL', { Stage: 'intent-capture' });
    const s = snap(audit, { 'intent-capture': '?' });
    expect(agent(s, 'product-lead')).toMatchObject({ verdict: 'READY', note: expect.stringContaining('your approval is separate') });
    expect(s.waiting?.kind).toBe('approval');
    const review = s.feed.find((f) => f.type === 'REVIEW_COMPLETED');
    expect(review).toMatchObject({ title: 'Product Lead review: READY', sub: 'Intent Capture & Framing \u00b7 round 1', message: expect.stringContaining('Your approval is still needed') });

    const approved = snap(audit + block('2026-11-20T14:32:45Z', 'GATE_APPROVED', { Stage: 'intent-capture', Actor: 'Jane Doe', 'User Input': 'Approve' }), { 'intent-capture': 'x' });
    const gate = approved.feed.find((f) => f.type === 'GATE_APPROVED');
    expect(gate).toMatchObject({ title: 'You approved Intent Capture & Framing', sub: 'approved by Jane Doe' });
    expect(gate?.agentId).toBeUndefined();
  });

  it('describes writing files and failing checks', () => {
    let s = snap(START + block('2026-11-20T13:20:00Z', 'ARTIFACT_CREATED', { File: '/x/intent-capture-questions.md', Context: 'ideation > intent-capture > intent-capture-questions.md' }), { 'intent-capture': '-' });
    expect(agent(s, 'product')?.bubble).toBe('Writing intent-capture-questions.md');
    s = snap(START + block('2026-11-20T13:21:00Z', 'SENSOR_FAILED', { 'Sensor ID': 'claim-sources', 'Stage slug': 'intent-capture', 'Findings count': '3' }), { 'intent-capture': '-' });
    expect(agent(s, 'product')?.bubble).toBe('Fixing claim-sources findings');
  });

  it('ignores events from a previous attempt at the stage', () => {
    const audit = START + block('2026-11-20T13:16:00Z', 'DECISION_RECORDED', { Stage: 'intent-capture', Decision: 'old?' }) +
      block('2026-11-20T13:20:00Z', 'STAGE_STARTED', { Stage: 'intent-capture', Agent: 'aidlc-product-agent' });
    expect(snap(audit, { 'intent-capture': '-' }).waiting).toBeNull();
  });

  it('follows the stage transition after a gate approval', () => {
    const audit = START +
      block('2026-11-20T14:32:45Z', 'GATE_APPROVED', { Stage: 'intent-capture', 'User Input': 'Approve' }) +
      block('2026-11-20T14:32:45Z', 'STAGE_COMPLETED', { Stage: 'intent-capture' }) +
      block('2026-11-20T14:32:45Z', 'STAGE_STARTED', { Stage: 'requirements-analysis', Agent: 'aidlc-product-agent' });
    const s = snap(audit, { 'intent-capture': 'x', 'requirements-analysis': '-' });
    expect(s.currentStage).toBe('requirements-analysis');
    expect(s.phase).toBe('inception');
    expect(agent(s, 'product')?.bubble).toBe('Working on Requirements Analysis');
    expect(agent(s, 'architect')?.state).toBe('idle');
    expect(s.feed.map((f) => f.title)).toContain('You approved Intent Capture & Framing');
  });

  it('puts the conductor to work on orchestrator-led stages', () => {
    const s = snap(block('2026-11-20T13:14:49Z', 'STAGE_STARTED', { Stage: 'workspace-scaffold', Agent: 'orchestrator' }), { 'workspace-scaffold': '-' });
    expect(agent(s, 'conductor')).toMatchObject({ state: 'active', bubble: 'Working on Workspace Scaffold' });
  });

  it('reports completion and idles everyone', () => {
    const s = snap(START + block('2026-11-20T18:00:00Z', 'WORKFLOW_COMPLETED'), { 'intent-capture': 'x', 'requirements-analysis': 'x', 'nfr-requirements': 'x' });
    expect(s.completed).toBe(true);
    expect(s.agents.every((a) => a.state === 'idle')).toBe(true);
    expect(s.lastActivityAt).toBe('2026-11-20T18:00:00Z');
  });

  it('is safe with no data at all', () => {
    const s = deriveSnapshot([] as AuditEvent[], [], { stages: [] });
    expect(s.agents.map((a) => a.id)).toEqual(['conductor']);
    expect(s.currentStage).toBeNull();
    expect(s.waiting).toBeNull();
    expect(s.startedAt).toBeNull();
  });
});
