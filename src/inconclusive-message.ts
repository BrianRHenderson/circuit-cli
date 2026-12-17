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
      return {
        reason: `at least one model call reported no ${gap.metric === 'cost' ? 'cost' : 'token usage'}.`,
        fix: 'Pass usage to scripted responses, or use a provider that reports it.',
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

/** The message for a matcher that couldn't decide: what it couldn't prove, why, how to fix it and where to read more. */
export function explainGap(gap: Gap, explanation: string, negated: boolean): string {
  const claim = `Can't prove "${negated ? 'not ' : ''}${explanation}"`;
  const { reason, fix, link } = advice(gap);
  return [claim + ': ' + reason, fix, link].join('\n  ');
}
