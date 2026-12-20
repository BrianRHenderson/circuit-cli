import { randomUUID } from 'node:crypto';
import {
  snapshot,
  validateExecution,
  type Agent,
  type CompletedExecution,
  type Message,
  type RunOptions,
} from './core.js';
export type Run = <I, O>(agent: Agent<I, O>, options: RunOptions<I>) => Promise<CompletedExecution<I, O>>;
export interface ChatOptions<I, O> {
  history?: readonly Message[];
  timeout?: number;
  /** Read after every turn, as `run`'s `state` option. */
  state?: RunOptions<I>['state'];
  from?: readonly CompletedExecution<I, O>[];
}
export interface Conversation<I, O> {
  readonly turns: readonly CompletedExecution<I, O>[];
  readonly history: readonly Message[];
  send(input: I): Promise<CompletedExecution<I, O>>;
  simulate(user: (history: readonly Message[]) => I | Promise<I>): Promise<CompletedExecution<I, O>>;
  turn(index: number): CompletedExecution<I, O>;
  reset(seed?: readonly Message[]): void;
  branch(index: number): Conversation<I, O>;
}
export function conversations(run: Run) {
  return function create<I, O>(agent: Agent<I, O>, options: ChatOptions<I, O> = {}): Conversation<I, O> {
    let seed = snapshot(options.history ?? []),
      history = [...seed];
    const turns: CompletedExecution<I, O>[] = [];
    function append(record: CompletedExecution<I, O>) {
      if (record.status !== 'completed' || !record.outputAvailable)
        throw Error('A conversation requires completed turns with output.');
      turns.push(record);
      history.push({ role: 'user', content: record.input }, { role: 'assistant', content: record.output });
    }
    for (const record of options.from ?? []) append(validateExecution(record) as CompletedExecution<I, O>);
    let tail = Promise.resolve(),
      pending = 0;
    const chat: Conversation<I, O> = {
      get turns() {
        return Object.freeze([...turns]);
      },
      get history() {
        return snapshot(history);
      },
      send(input) {
        return chat.simulate(() => input);
      },
      simulate(user) {
        pending++;
        const send = tail
          .then(async () => {
            const input = await user(chat.history);
            const record = await run(agent, {
              input,
              history,
              turnId: randomUUID(),
              timeout: options.timeout,
              ...(options.state ? { state: options.state } : {}),
            });
            append(record);
            return record;
          })
          .finally(() => {
            pending--;
          });
        tail = send.then(
          () => {},
          () => {},
        );
        return send;
      },
      turn(index) {
        const record = turns[index - 1];
        if (!record) throw Error('Conversation has no turn ' + index + ' (turns are numbered from 1).');
        return record;
      },
      branch(index) {
        chat.turn(index);
        return create(agent, {
          history: seed,
          from: turns.slice(0, index),
          timeout: options.timeout,
          state: options.state,
        });
      },
      reset(initial = []) {
        if (pending) throw Error('Cannot reset during a pending turn.');
        seed = snapshot(initial);
        history = [...seed];
        turns.length = 0;
      },
    };
    return chat;
  };
}
