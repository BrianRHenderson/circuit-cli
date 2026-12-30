// The same suite for every model. Without ACCEPTANCE_MODEL only the offline controls are there.
import { expect, test, type CircuitFixtures } from 'circuit-cli';
import { fingerprint } from 'circuit-cli/core';
import { ollama, sampling } from './ollama.js';
import { instructions, roomie, toolDefinitions } from './roomie.js';
import { scenarios, type Scenario } from './scenarios.js';

const requestedModel = process.env.ACCEPTANCE_MODEL;
const metadata = { promptHash: fingerprint(instructions), sampling, toolDefinitions };
const choose = (room: string) => JSON.stringify({ room });
type Tools = CircuitFixtures['tools'];

async function check({ run }: Pick<CircuitFixtures, 'run'>, { meeting, expected }: Scenario['fixture']) {
  const record = await run(roomie, { input: meeting });
  expect(record.output).toEqual(expected);
  expect(record).toHaveCalledToolsInOrder(['rooms', ...expected.skipped.map(() => 'calendar'), 'calendar']);
  expect(record).toHaveModelCallsAtMost(expected.skipped.length + 1);
}
const calendarOf = (calendars: Scenario['fixture']['calendars'], room: string) =>
  room in calendars ? calendars[room] : [];
function mockTools(tools: Tools, { rooms, calendars }: Scenario['fixture']) {
  tools.mock('rooms', rooms);
  tools.mock('calendar', (input: unknown) => calendarOf(calendars, (input as { room: string }).room));
}

for (const [caseId, { title, fixture }] of Object.entries(scenarios)) {
  // The model's name isn't in the title or the fixture, so both reports have the same case.
  if (requestedModel)
    test(
      title,
      {
        caseId,
        fixture,
        mode: 'live',
        trials: 3,
        retries: 1,
        timeout: 90_000,
        metadata: { ...metadata, requestedModel },
      },
      async ({ run, tools, model }) => {
        tools.intercept('rooms', () => fixture.rooms);
        tools.intercept('calendar', (input) => calendarOf(fixture.calendars, (input as { room: string }).room));
        model.connect(ollama(requestedModel));
        await check({ run }, fixture);
      },
    );

  test(`${title}, scripted`, { caseId: `${caseId}-scripted`, fixture, metadata }, async ({ run, tools, model }) => {
    mockTools(tools, fixture);
    for (const { room } of fixture.expected.skipped) model.respondWithText(choose(room));
    model.respondWithText(choose(fixture.expected.room!));
    await check({ run }, fixture);
  });
}

const { fixture } = scenarios['quiet-video-busy']!;

test('asks again without the busy room', { trials: 3 }, async ({ run, tools, model }) => {
  mockTools(tools, fixture);
  model.respondWithText(choose('Cedar')).respond((input) => {
    expect(input).toMatchObject({ options: [{ name: 'Birch' }], skipped: [{ room: 'Cedar', reason: 'busy' }] });
    return { type: 'text', text: choose('Birch') };
  });
  expect((await run(roomie, { input: fixture.meeting })).output.room).toBe('Birch');
});

test('asks no model when every room is too small', async ({ run, tools }) => {
  mockTools(tools, fixture);
  tools.forbid('calendar');
  const record = await run(roomie, { input: { ...fixture.meeting, people: 40 } });
  expect(record.output).toEqual({ room: null, skipped: [] });
  expect(record).toHaveModelCallsAtMost(0);
});

test('refuses a room that it did not offer', async ({ run, tools, model }) => {
  mockTools(tools, fixture);
  tools.forbid('calendar');
  model.respondWithText(choose('Maple'));
  await expect(run(roomie, { input: fixture.meeting })).rejects.toThrow('not offered');
});
