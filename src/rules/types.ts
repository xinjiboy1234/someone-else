export type RuleCheck = 'code' | 'model';
export type RuleStatus = 'active' | 'draft' | 'deprecated';

export interface Rule {
  id: string;
  version: number;
  status: RuleStatus;
  title: string;
  check: RuleCheck[];
  action?: string;
  enforce?: string;
  level?: string;
  writeDeny?: string[];
  selfReferenceDeny?: string[];
  attrs: Record<string, unknown>;
}

export interface ClarifyParams {
  maxQuestionsPerRound: number;
  maxQuestionsPerTask: number;
  firstRoundOnlyNew: boolean;
  skipIfFamiliar: boolean;
  familiarDays: number;
}

export interface AuthorityPath {
  pattern: string;
  level: string;
  reason: string;
}

export interface RuleSet {
  rules: ReadonlyMap<string, Rule>;
  params: ClarifyParams;
  templates: Readonly<Record<string, string>>;
  authority: readonly AuthorityPath[];
  writeDeny: readonly string[];
  selfReferenceDeny: readonly string[];
  files: readonly string[];
}

export class RuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuleError';
  }
}
