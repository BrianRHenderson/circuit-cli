---
description: Test multi-turn agents with conversations, branches and simulated users.
---

# Conversations

The `conversation` fixture runs an agent across several turns, carrying message history between them. Each turn is a full execution record.

```ts
test('remembers context across turns', async ({ conversation, tools }) => {
  tools.mock('getOrder', { id: 'ORD-1', status: 'shipped' });
  const chat = conversation(agent);

  await chat.send('Where is ORD-1?');
  await chat.send('Can you refund it?');

  expect(chat.turn(1)).toHaveCalledToolWith('getOrder', { orderId: 'ORD-1' });
  expect(chat.turn(2)).not.toHaveCalledTool('getOrder');
  expect(chat).toHaveCalledToolTimes('getOrder', 1);
});
```

Your adapter reads prior messages from `context.history` and should declare `capabilities.conversation: true`.

## Starting a conversation

```ts
const chat = conversation(agent);
const seeded = conversation(agent, { history: [{ role: 'user', content: 'My order is ORD-5' }] });
const resumed = conversation(agent, { from: earlier.turns });
```

| Option | Description |
| --- | --- |
| `history` | Seed messages: `{ role: 'user' \| 'assistant' \| 'system', content }` |
| `from` | Resume from a recorded sequence of turns |
| `timeout` | Per-turn timeout |
| `state` | Read after every turn, like `run`'s [`state` option](/guide/fixtures#checking-the-record-not-just-the-trace) |

## Sending

```ts
const turn = await chat.send('Refund it');
```

`send` resolves with the turn's completed execution. Concurrent sends on one chat run **in submission order**:

```ts
const [first, second] = await Promise.all([chat.send('Find ORD-1'), chat.send('Find ORD-2')]);
expect(chat.turn(1)).toBe(first);
```

A turn that fails doesn't join the chat. `send` rejects with an `ExecutionError` and the failed record is on `error.execution`.

## Reading turns

| Member | Description |
| --- | --- |
| `chat.turn(n)` | The *n*th completed turn, starting at **1** |
| `chat.turns` | All completed turns |
| `chat.history` | The accumulated messages |

Every event in a turn carries that turn's `turnId`. Tool matchers accept either a single turn or the whole chat.

## Branching

`branch(n)` creates an independent chat that continues from turn *n*. Use it to explore "what if the user had said something else?"

```ts
const fork = chat.branch(1);
await fork.send('Actually, cancel the order');
```

::: warning Shared state
Branches have independent message history, but your mocks, fixtures and any application state you share between them are still shared.
:::

## Simulated users

`simulate` lets a function play the user for one turn. It receives the history and returns the next input.

```ts
await chat.simulate((history) => {
  const last = history.at(-1);
  return String(last?.content).includes('order number') ? 'ORD-1' : 'I need help with a refund';
});
```

The function can be async, so it can call another model to role-play a customer.

## Resetting

```ts
chat.reset();                                         // clear everything
chat.reset([{ role: 'system', content: 'VIP user' }]); // clear and reseed
```
