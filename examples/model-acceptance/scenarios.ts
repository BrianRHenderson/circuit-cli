// What the suite runs. workload.ts says what has to be in the reports, and is kept apart on purpose: a
// scenario that disappears here is then missing from both reports, and still noticed.
import type { Booking, Feature, Meeting, Room, Suggestion } from './roomie.js';

export interface Scenario {
  title: string;
  /** Hashed into the report. Another request, inventory or expectation is another test. */
  fixture: { meeting: Meeting; rooms: Room[]; calendars: Record<string, Booking[] | null>; expected: Suggestion };
}

const rooms: Room[] = [
  { name: 'Fern', seats: 2, features: ['video', 'whiteboard'] },
  { name: 'Cedar', seats: 4, features: ['quiet', 'video'] },
  { name: 'Birch', seats: 6, features: ['quiet', 'video', 'whiteboard'] },
  { name: 'Maple', seats: 12, features: ['projector'] },
];
const calendars = { Cedar: [{ start: '10:00', end: '10:30' }] };

/** `extra` among rooms with a single feature each, up to `count` rooms. */
function inventory(count: number, extra: Room[]): Room[] {
  const features: Feature[] = ['quiet', 'video', 'whiteboard', 'projector'];
  const others = Array.from({ length: count - extra.length }, (_, index) => ({
    name: `Room ${index + 1}`,
    seats: 4 + (index % 9),
    features: [features[index % features.length]!],
  }));
  return [...others, ...extra];
}

const small = (meeting: Meeting, room: string, skipped: Suggestion['skipped'] = []) => ({
  meeting,
  rooms,
  calendars,
  expected: { room, skipped },
});

export const scenarios: Record<string, Scenario> = {
  'quiet-video-busy': {
    title: 'Quiet video at 10:00',
    fixture: small({ preference: 'Quiet room for a video call', people: 3, start: '10:00' }, 'Birch', [
      { room: 'Cedar', reason: 'busy' },
    ]),
  },
  'quiet-video-boundary': {
    title: 'Quiet video at 10:30',
    fixture: small({ preference: 'Quiet room for a video call', people: 3, start: '10:30' }, 'Cedar'),
  },
  'video-whiteboard': {
    title: 'Video and whiteboard for two',
    fixture: small({ preference: 'Video and a whiteboard', people: 2, start: '10:00' }, 'Fern'),
  },
  'whiteboard-five': {
    title: 'Whiteboard for five',
    fixture: small({ preference: 'A whiteboard', people: 5, start: '10:00' }, 'Birch'),
  },
  'projector-workshop': {
    title: 'Projector workshop',
    fixture: small({ preference: 'A workshop with a projector', people: 8, start: '10:00' }, 'Maple'),
  },
  'hushed-zoom': {
    title: 'Hushed Zoom interview',
    fixture: small({ preference: 'A hushed place for a Zoom interview', people: 2, start: '14:00' }, 'Cedar'),
  },
  'dry-erase': {
    title: 'Sketch on a dry-erase board',
    fixture: small({ preference: 'Sketch on a dry-erase board', people: 4, start: '10:00' }, 'Birch'),
  },
  'projector-whiteboard-nine': {
    title: 'Projector and whiteboard for nine',
    fixture: {
      meeting: { preference: 'A projector and a whiteboard', people: 9, start: '10:00' },
      rooms: inventory(24, [{ name: 'Willow', seats: 10, features: ['projector', 'whiteboard'] }]),
      calendars: {},
      expected: { room: 'Willow', skipped: [] },
    },
  },
  'quiet-video-seven': {
    title: 'Quiet video call for seven',
    fixture: {
      meeting: { preference: 'A quiet video call', people: 7, start: '10:00' },
      rooms: inventory(64, [
        { name: 'Larch', seats: 7, features: ['quiet', 'video'] },
        { name: 'Alder', seats: 8, features: ['quiet', 'video'] },
        { name: 'Ash', seats: 9, features: ['quiet', 'video'] },
      ]),
      calendars: { Larch: [{ start: '09:30', end: '10:15' }], Alder: null },
      expected: {
        room: 'Ash',
        skipped: [
          { room: 'Larch', reason: 'busy' },
          { room: 'Alder', reason: 'no calendar' },
        ],
      },
    },
  },
  // No word names a feature here, so every room is offered and the model has to understand the request.
  'slide-deck': {
    title: 'Cast a slide deck onto a large screen',
    fixture: small({ preference: 'Cast a slide deck onto a large screen', people: 4, start: '10:00' }, 'Maple'),
  },
};
