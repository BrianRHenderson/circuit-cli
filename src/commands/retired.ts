// Commands that Circuit no longer has, and what to do instead. They stay retired: a script that still
// calls one gets the replacement in the error, not a search through the changelog.
const guide = 'https://brianrhenderson.github.io/circuit-cli/guide/';

const hints: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'generate',
    [
      'circuit generate was removed in 0.24.0.',
      'Draft judge cases with any model, and save each one as a line in the case file (JSONL).',
      'Leave out "reviewed", so a draft does not run until someone has checked it.',
      guide + 'judge-tests#drafting-cases-with-a-model',
    ],
  ],
  [
    'review',
    [
      'circuit review was removed in 0.25.0.',
      'Open the case file in an editor. Inspect each case and correct its "expected" verdict.',
      'Set "reviewed": true only once you are sure of the verdict.',
      guide + 'judge-tests#reviewing-cases',
    ],
  ],
  [
    'compare',
    [
      'circuit compare was removed in 0.31.0.',
      'For future runs, save a baseline with circuit test --save-baseline <name>, then use circuit test --compare <name>.',
      'This cannot compare two report files that already exist. For those, use pairReports from circuit-cli/report in a script.',
      guide + 'ci#baselines',
      guide + 'ci#comparing-two-reports',
    ],
  ],
]);

/** What to do instead of a retired command, or undefined for a name that never was one. */
export function retiredHint(name: string): string | undefined {
  return hints.get(name)?.join('\n  ');
}
