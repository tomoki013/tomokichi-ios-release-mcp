/**
 * What a tool hands back. `ok: false` reaches the client as an MCP error, so
 * "I refused" can't be mistaken for "I did it" by skimming the text.
 */
export interface ToolResult {
  ok: boolean;
  text: string;
}

export function done(...lines: string[]): ToolResult {
  return { ok: true, text: lines.join('\n') };
}

export function blocked(...lines: string[]): ToolResult {
  return { ok: false, text: lines.join('\n') };
}

export interface Check {
  id: string;
  label: string;
  ok: boolean;
  /** A failed "warning" is shown but does not stop the operation. */
  severity: 'error' | 'warning';
  detail?: string;
}

export function checksPass(checks: Check[]): boolean {
  return checks.every((c) => c.ok || c.severity === 'warning');
}

export function formatChecks(title: string, checks: Check[]): string {
  return [
    title,
    '',
    ...checks.map((c) => `${c.ok ? '✓' : c.severity === 'warning' ? '⚠' : '✗'} ${c.label}${c.detail ? ` — ${c.detail}` : ''}`),
    '',
    checksPass(checks) ? 'Ready.' : 'Not ready — resolve the ✗ items above.',
  ].join('\n');
}

/** One line of a multi-step operation. */
export interface Step {
  ok: boolean;
  line: string;
}

export function formatSteps(steps: Step[]): string[] {
  return steps.map((s) => `${s.ok ? '✓' : '⚠'} ${s.line}`);
}

export const short = (sha: string): string => sha.slice(0, 7);

export function truncated(lines: string[], max: number, indent = ''): string[] {
  return lines.length > max ? [...lines.slice(0, max), `${indent}... ${lines.length - max} more`] : lines;
}
