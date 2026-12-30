// The application under test: it suggests a meeting room. Code decides which rooms fit, the model picks one
// of them, and a calendar can send it back for another choice. Nothing is booked.
import { controlled, defineAdapter } from 'circuit-cli';
import { wrapOpenAI, type OpenAIChatCompletion } from 'circuit-cli/openai';
import { ollama, sampling } from './ollama.js';

export type Feature = 'quiet' | 'video' | 'whiteboard' | 'projector';
export interface Room {
  name: string;
  seats: number;
  features: Feature[];
}
export interface Meeting {
  preference: string;
  people: number;
  /** Meetings take 30 minutes. */
  start: string;
}
export interface Booking {
  start: string;
  end: string;
}
export interface Skipped {
  room: string;
  reason: 'busy' | 'no calendar';
}
export interface Suggestion {
  room: string | null;
  skipped: Skipped[];
}

export const instructions =
  'You pick a meeting room. Answer with one name from "options" that suits the request best. ' +
  'Rooms in "skipped" are not available.';

export const toolDefinitions = {
  rooms: { description: 'List every room with its seats and features', parameters: {} },
  calendar: { description: 'List the bookings of a room, or null without a calendar', parameters: { room: 'string' } },
};

const words: Record<Feature, RegExp> = {
  quiet: /quiet|hushed/i,
  video: /video|zoom/i,
  whiteboard: /whiteboard|dry-erase/i,
  projector: /projector/i,
};

/** The rooms worth offering, smallest first. When some have every requested feature, only those. */
export function shortlist(rooms: readonly Room[], { preference, people }: Meeting): Room[] {
  const wanted = (Object.keys(words) as Feature[]).filter((feature) => words[feature].test(preference));
  const large = rooms.filter((room) => room.seats >= people).sort((a, b) => a.seats - b.seats);
  const complete = large.filter((room) => wanted.every((feature) => room.features.includes(feature)));
  return complete.length ? complete : large;
}

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const overlaps = (start: string, booking: Booking) =>
  minutes(start) < minutes(booking.end) && minutes(start) + 30 > minutes(booking.start);

interface Choice {
  request: Meeting;
  options: Room[];
  skipped: Skipped[];
}
const question = (model: string, choice: Choice) => ({
  model,
  ...sampling,
  messages: [
    { role: 'system', content: instructions },
    { role: 'user', content: JSON.stringify(choice) },
  ],
  response_format: {
    type: 'json_schema',
    json_schema: {
      name: 'choice',
      schema: {
        type: 'object',
        properties: { room: { enum: choice.options.map(({ name }) => name) } },
        required: ['room'],
      },
    },
  },
});

/** Only `stop` ends an answer here, because no tool is offered. */
function readRoom({ choices }: OpenAIChatCompletion) {
  const { finish_reason, message } = choices[0]!;
  if (finish_reason !== 'stop') throw Error('The model asked for a tool that it was not offered.');
  return (JSON.parse(message.content!) as { room: string }).room;
}

/** The agent with one of the models. A scripted test calls no server. */
export const roomie = (model: string) =>
  defineAdapter<Meeting, Suggestion>({
    name: 'roomie',
    capabilities: { ...controlled, live: true, cancellation: true },
    async execute(request, context) {
      const { callTool } = context;
      // An answer that was cut off can still be valid JSON. The wrapper checks why it ended, and Circuit then
      // reports an interruption, which is an error of the trial and not a wrong answer.
      const { completions } = wrapOpenAI(ollama(), context).chat;
      let options = shortlist(await callTool<Room[]>('rooms', {}), request);
      const skipped: Skipped[] = [];
      while (options.length) {
        const room = readRoom(await completions.create(question(model, { request, options, skipped })));
        if (!options.some(({ name }) => name === room)) throw Error('The model chose a room that it was not offered.');
        const bookings = await callTool<Booking[] | null>('calendar', { room });
        if (bookings && !bookings.some((booking) => overlaps(request.start, booking))) return { room, skipped };
        skipped.push({ room, reason: bookings ? 'busy' : 'no calendar' });
        options = options.filter(({ name }) => name !== room);
      }
      return { room: null, skipped };
    },
  });
