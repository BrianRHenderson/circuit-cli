# Conversations

[← Docs home](README.md)

Use `conversation` to test multi-turn behavior. Each `send` runs the agent once with the accumulated history and returns a completed execution.

```ts
test('remembers the order across turns', async ({ conversation, tools }) => {
  tools.mock('getOrder', { status: 'shipped' });
  const chat = conversation(agent, { history: [{ role: 'user', content: 'Hi' }] });

  await chat.send('Where is ORD-1?');
  const second = await chat.send('And when will it arrive?');

  expect(chat.turn(1)).toHaveCalledTool('getOrder');
  expect(second).not.toHaveCalledTool('getOrder');
  expect(chat).toHaveCalledToolTimes('getOrder', 1);
});
```

## API

| Call                                        | Description                                                         |
| ------------------------------------------- | ------------------------------------------------------------------- |
| `conversation(agent, { history })`          | Start a chat, optionally with seed messages                         |
| `conversation(agent, { from: chat.turns })` | Resume from a recorded sequence of turns                            |
| `await chat.send(input)`                    | Run one turn. Concurrent sends on one chat run in submission order. |
| `chat.turn(n)`                              | The nth turn, starting at 1                                         |
| `chat.turns`                                | All completed turns                                                 |
| `chat.branch(n)`                            | A new chat that continues from turn `n`                             |
| `await chat.simulate(history => nextInput)` | Let a function play the user for one turn                           |
| `chat.reset(seed?)`                         | Clear the session, optionally with new seed messages                |

## Behavior to know

- Each turn has a unique ID, shared by all of its events.
- Tool matchers work on a single turn or on the whole chat.
- Branches have independent history, but fixtures and application state that you share between them are still shared.
- A failed turn doesn't append to the chat. The failed execution is available as `ExecutionError.execution`.
- For conversation support, the adapter should declare `capabilities.conversation: true` and read `context.history`.
