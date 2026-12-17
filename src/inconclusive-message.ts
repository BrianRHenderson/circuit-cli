// Why a matcher couldn't decide, and what the user can change so it can. Matchers describe the
// missing evidence as a Gap; this module owns the wording, so every matcher explains it the same way.
import type { Coverage } from './records.js';

const docs = 'https://brianrhenderson.github.io/circuit-cli/';

export type Gap =
  | { kind: 'tools' | 'models'; coverage: Coverage; adapter: string }
  | { kind: 'usage'; metric: 'tokens' | 'cost' }
  | { kind: 'redacted' };

interface Advice {
  reason: string;
  fix: string;
  link: string;
}
const callName = { tools: 'context.callTool', models: 'context.callModel' } as const;
const noun = { tools: 'tool calls', models: 'model calls' } as const;

function advice(gap: Gap): Advice {
  switch (gap.kind) {
    case 'tools':
    case 'models':
      if (gap.adapter === 'function')
        return {
          reason: `this agent is a plain function, so Circuit can't see its ${noun[gap.kind]}.`,
          fix: `Wrap it with defineAdapter and route ${noun[gap.kind]} through ${callName[gap.kind]}.`,
          link: docs + 'guide/running-agents#adapters',
        };
      if (gap.coverage === 'partial')
        return {
          reason: `adapter "${gap.adapter}" declares ${gap.kind}: 'partial', so some ${noun[gap.kind]} may be invisible.`,
          fix: `If every one goes through ${callName[gap.kind]}, declare ${gap.kind}: 'complete'.`,
          link: docs + 'guide/concepts#coverage',
        };
      return {
        reason: `adapter "${gap.adapter}" declares ${gap.kind}: '${gap.coverage}'.`,
        fix: `Route ${noun[gap.kind]} through ${callName[gap.kind]} and declare ${gap.kind}: 'complete'.`,
        link: docs + 'guide/concepts#coverage',
      };
    case 'usage':
      return gap.metric === 'cost'
        ? {
            reason: 'at least one model call has no cost.',
            fix: "Set pricing on the adapter or wrapper to estimate cost from tokens, or give scripted usage a cost and a source.",
            link: docs + 'guide/scripting-models#usage-and-cost',
          }
        : {
            reason: 'at least one model call reported no token usage.',
            fix: 'Pass usage to scripted responses, or use a provider that reports token counts.',
            link: docs + 'guide/scripting-models#usage-and-cost',
          };
    case 'redacted':
      return {
        reason: 'the record is redacted, so arguments and results are hidden.',
        fix: 'Assert on the unredacted record inside the test, before it is saved.',
        link: docs + 'guide/redaction',
      };
  }
}

const coverages = ['complete', 'partial', 'unavailable'];
/** Whether a value is a well-formed Gap. Custom matchers return gaps, so they are checked. */
export function isGap(value: unknown): value is Gap {
  const gap = value as Record<string, unknown> | null;
  if (!gap || typeof gap !== 'object') return false;
  switch (gap.kind) {
    case 'tools':
    case 'models':
      return coverages.includes(gap.coverage as string) && typeof gap.adapter === 'string';
    case 'usage':
      return gap.metric === 'tokens' || gap.metric === 'cost';
    case 'redacted':
      return true;
    default:
      return false;
  }
}

/**
 * The message for a matcher that couldn't decide: what it couldn't prove, why, how to fix it and
 * where to read more. Undefined for a malformed gap, so the caller keeps the matcher's own text.
 */
export function explainGap(gap: unknown, explanation: string, negated: boolean): string | undefined {
  if (!isGap(gap)) return undefined;
  const claim = negated ? `Can't prove that "${explanation}" is false` : `Can't prove "${explanation}"`;
  const { reason, fix, link } = advice(gap);
  return [claim + ': ' + reason, fix, link].join('\n  ');
}
