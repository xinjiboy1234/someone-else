export const TASK_STATES = [
  'clarifying',
  'planning',
  'awaiting_plan_approval',
  'developing',
  'checking',
  'deploying',
  'delivering',
  'delivered',
  'partial',
  'awaiting_owner',
  'stopped',
  'taken_over',
  'cancelled',
  'closed',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const TERMINAL_STATES: readonly TaskState[] = ['cancelled', 'closed'];
export const PAUSED_STATES: readonly TaskState[] = ['awaiting_owner', 'stopped', 'taken_over'];

export const PHASES = ['clarify', 'plan', 'develop', 'check', 'deploy', 'deliver', 'explain'] as const;
export type Phase = (typeof PHASES)[number];

export type ActorKind = 'requester' | 'owner' | 'agent' | 'system' | 'platform';

export const EVENT_TYPES = [
  'requirement_submitted',
  'requester_replied',
  'clarification_needed',
  'clarification_complete',
  'plan_ready',
  'plan_approved',
  'plan_rejected',
  'development_finished',
  'check_finished',
  'deploy_finished',
  'delivered',
  'decisions_answered',
  'merged',
  'owner_stop',
  'owner_takeover',
  'owner_resume',
  'owner_cancel',
  'error',
  'security_event',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export type OutboxKind =
  | 'ask_requester'
  | 'delivered_notice'
  | 'partial_notice'
  | 'blocking'
  | 'identity_truth';

export type PlanGate = 'auto' | 'wait';

export interface Task {
  taskId: string;
  title: string;
  requesterId: string;
  channel: string;
  status: TaskState;
  planGate: PlanGate;
  branch: string | null;
  baseCommit: string | null;
  headCommit: string | null;
  testEnvUrl: string | null;
  reportVersion: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface StoredEvent {
  eventId: number;
  taskId: string;
  type: EventType;
  actorKind: ActorKind;
  actorId: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface PlanStep {
  id: string;
  title: string;
  detail?: string;
  files?: string[];
}

export interface Plan {
  summary: string;
  steps: PlanStep[];
  /** 需求与依据：每条附对方原话（7.2）。 */
  confirmed?: Array<{ item: string; quote: string }>;
  /** 计划阶段就确定、但未逐条进 decisions 的假设。 */
  assumptions?: string[];
}

export interface CandidateQuestion {
  text: string;
  options: string[];
  recommended: string;
  reason: string;
  kind: 'requirement' | 'implementation';
  visibleToRequester: boolean;
  costIfWrong: 'low' | 'high';
  searched: string[];
  answerableFrom?: string;
  /** 只有上一轮答复带出的新疑问，才允许在后续轮次追问（CLR-013）。 */
  fromLastReply?: boolean;
}

export type QuestionFilterReason = 'answerable' | 'implementation' | 'low_cost' | 'budget';
export type QuestionStatus = 'sent' | 'answered' | 'filtered' | 'stopped';

export interface QuestionRecord {
  questionId: number;
  taskId: string;
  round: number;
  text: string;
  options: string[];
  recommended: string;
  kind: 'requirement' | 'implementation';
  costIfWrong: 'low' | 'high';
  status: QuestionStatus;
  filterReason: QuestionFilterReason | null;
  answer: string | null;
  hitId: number | null;
  createdAt: string;
  answeredAt: string | null;
}

export type DecisionLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type DecisionStatus = 'confirmed' | 'pending_confirm' | 'excluded' | 'stopped';

export interface Decision {
  decisionId: number;
  taskId: string;
  level: DecisionLevel;
  ruleId: string | null;
  question: string;
  chosen: string;
  status: DecisionStatus;
  source: 'decision' | 'assumption';
  commitRef: string | null;
  revertHint: string | null;
  createdAt: string;
}

export type OutboxStatus = 'pending' | 'sent' | 'failed' | 'blocked';

export interface OutboxMessage {
  outboxId: number;
  taskId: string;
  kind: OutboxKind;
  channel: string;
  recipient: string;
  text: string;
  originalText: string | null;
  voicedText: string | null;
  voiceFallback: boolean;
  status: OutboxStatus;
  error: string | null;
  createdAt: string;
  sentAt: string | null;
}

export type JournalKind =
  | 'inbound'
  | 'transition'
  | 'model_call'
  | 'tool_call'
  | 'tool_blocked'
  | 'decision'
  | 'question_filtered'
  | 'git'
  | 'check'
  | 'deploy'
  | 'outbound'
  | 'error';

export interface JournalEntry {
  ts: string;
  taskId: string | null;
  seq: number;
  phase?: Phase;
  attempt?: number;
  kind: JournalKind;
  data: unknown;
  prevHash: string;
}

export interface ReportRecord {
  taskId: string;
  version: number;
  kind: 'delivered' | 'partial';
  baseCommit: string;
  headCommit: string;
  path: string;
  sha256: string;
  prBodySynced: boolean;
  createdAt: string;
}

export type Effect =
  | { type: 'start_phase'; phase: Phase }
  | { type: 'cancel_phase' }
  | { type: 'run_checks' }
  | { type: 'run_deploy' }
  | { type: 'generate_report'; kind: 'delivered' | 'partial' }
  | { type: 'outbox'; kind: OutboxKind }
  | { type: 'notify_owner'; level: 'info' | 'delivery' | 'blocking'; detail: string }
  | { type: 'close_task' };

export interface TransitionInput {
  task: Task;
  type: EventType;
  actorKind: ActorKind;
  actorId: string;
  payload: Record<string, unknown>;
}

export interface TransitionResult {
  next: TaskState;
  effects: Effect[];
}

export class StateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StateError';
  }
}
