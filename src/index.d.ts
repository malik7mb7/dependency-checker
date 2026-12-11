export type Ecosystem = "npm" | "pypi" | "composer";
export type Status = "ok" | "warn" | "fail" | "unknown" | "skipped";
export type Level = "info" | "warn" | "unknown" | "fail";

export interface Item {
  ecosystem: Ecosystem;
  name: string;
  source?: string;
  /** Reason the item is not from a registry; it is reported as skipped. */
  skip?: string;
  /** Why a "not found" answer may be expected (private index, custom repository). */
  privateHint?: string;
}

export interface Finding {
  code: string;
  level: Level;
  message: string;
  didYouMean?: string;
  similarTo?: string;
  replacement?: string;
  httpStatus?: number;
}

export interface Result {
  ecosystem: Ecosystem;
  name: string;
  sources: string[];
  status: Status;
  findings: Finding[];
  meta?: {
    latest?: string;
    versions?: number;
    firstRelease?: string;
    lastRelease?: string;
    downloads?: { period: "week" | "month"; count: number };
  };
}

export interface Summary {
  total: number;
  ok: number;
  warn: number;
  fail: number;
  unknown: number;
  skipped: number;
}

export interface CheckOptions {
  staleYears?: number;
  newDays?: number;
  concurrency?: number;
  timeout?: number;
  retries?: number;
  typosquat?: boolean;
  /** Patterns such as "@acme", "npm:@acme/*", "composer:acme/*". */
  private?: string[];
  /** Registry base URLs: npm, npm-downloads, pypi, composer. */
  registries?: Partial<Record<Ecosystem | "npm-downloads", string>>;
  userAgent?: string;
  now?: Date | number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export const VERSION: string;
export const ECOSYSTEMS: Ecosystem[];
export const DEFAULTS: Required<Pick<CheckOptions, "staleYears" | "newDays" | "concurrency" | "timeout" | "retries" | "typosquat">>;
export const DEFAULT_REGISTRIES: Record<Ecosystem | "npm-downloads", string>;

export function checkPackages(items: Item[], options?: CheckOptions): Promise<{ results: Result[]; summary: Summary }>;
export function exitCodeFor(summary: Summary, options?: { strict?: boolean }): 0 | 1 | 3;
export function parseInstallCommand(text: string): { items: Item[]; notes: string[]; unparsed: string[] };
export function scanProject(target?: string): { items: Item[]; notes: string[]; errors: string[]; files: string[] };
export function similarPopular(ecosystem: Ecosystem, name: string): { name: string; reason: string } | null;
export function normalizeName(ecosystem: Ecosystem, name: string): string;
export function invalidReason(ecosystem: Ecosystem, name: string): string | null;
export function ecosystemOf(value: string): Ecosystem | null;
