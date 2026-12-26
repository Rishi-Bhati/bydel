# `@bydel/client`

Zero-dependency TypeScript/JavaScript client library for [Bydel](../../README.md) (web, Electron, Node.js), plus an optional accessible `<BydelPrompt>` React component.

Conforms to [`clients/SPEC.md`](../SPEC.md) (Public API v1) and passes all 55 shared conformance fixtures, plus the optional ones for `unsubscribe()`, in [`clients/fixtures/`](../fixtures/).

## Features

- **Zero runtime dependencies** (~4.6 KB gzipped core ESM)
- **Browser-safe core entry (`@bydel/client`)** with zero `node:*` imports
- **Node/Electron file storage (`@bydel/client/node`)** via `fileStorage(path)`
- **Optional React component (`@bydel/client/react`)** (`<BydelPrompt>`, styled or headless render-prop, accessible & keyboard-usable, React as an optional peer dependency)
- Full prompt state machine (`not_asked`, `later`, `never`, `pending`, `subscribed`)
- Server-driven `prompt_policy` timing (`first_ask_after_days`, `reask_after_days`, `max_asks`)
- Daily `sync()` throttling (24h) with `ETag` / `If-None-Match` and clock-skew safety
- Offline queue (50-item cap, event deduplication, FIFO flush, exponential backoff with jitter, `Retry-After`)
- `challenge_required` browser handoff via `openUrl`
- Storage v1 schema, corruption recovery, v0→v1 migration, and forward-compatibility
- Injectable `fetch` (or `http`), `now`/`clock`, `random`/`rng`, and `uuid` for deterministic tests

## Installation

```sh
npm install @bydel/client
```

> Or build from a checkout:

```sh
npm --prefix clients/typescript run build
# then reference it locally, e.g. "@bydel/client": "file:../bydel/clients/typescript"
```

## Quick Start (Web / Browser)

```ts
import { Bydel, localStorageStorage } from "@bydel/client";

const bydel = new Bydel({
  projectUrl: "https://news.example.com", // or "https://bydel.example.com/p/example"
  platform: "website",
  storage: localStorageStorage(),
});

await bydel.sync();

if (bydel.prompt.shouldAsk({ goodMoment: true })) {
  bydel.prompt.shown();
  // Show your own UI, or use <BydelPrompt client={bydel} />
}

const result = await bydel.prompt.subscribe({
  email: "user@example.com",
  name: "Alex",
});
```

## Quick Start (Electron / Node.js)

```ts
import { Bydel } from "@bydel/client";
import { fileStorage } from "@bydel/client/node";

const bydel = new Bydel({
  projectUrl: "https://news.example.com",
  platform: "linux",
  version: "3.1.0-beta.2",
  buildChannel: "beta",
  storage: fileStorage("/path/to/app-config/bydel.json"),
  openUrl: (url) => {
    // e.g. Electron shell.openExternal(url)
  },
});

await bydel.sync();
```

## Unsubscribing from the app

```ts
if (bydel.canUnsubscribe()) {
  const result = await bydel.unsubscribe();
  if (result.ok) showMessage("You are unsubscribed.");
  else if (result.error === "signup_uncertain")
    showMessage("We stopped your sign-up. If you still get an email, use the unsubscribe link in it.");
  else showError("Could not unsubscribe. Check your connection and try again.");
}
```

`unsubscribe()` ends the sign-up this install made: it unsubscribes a confirmed address and withdraws one that is still waiting for confirmation. It never needs the email address.

`signup_uncertain` means that a sign-up from this app never got an answer, for example because the connection dropped. The client no longer sends it, but it may have arrived, and then only the link in the email ends it.

`canUnsubscribe()` is `false` when the app has no proof of its sign-up: the person finished signing up in the browser, or signed up before the app used a version with `unsubscribe()`. Point them to the unsubscribe link in any email then.

If somebody typed an address that was already subscribed, `unsubscribe()` succeeds but leaves that subscription alone, because only its owner may end it.

## On your server (`@bydel/client/server`)

For products that already have their own sign-up and login: tell Bydel who ticked the newsletter box. Needs a project API key with the **Subscribers** permission. Never ship that key to a browser or app.

```ts
import { BydelServer } from "@bydel/client/server";

const bydel = new BydelServer({
  projectUrl: "https://news.example.com",
  apiKey: process.env.BYDEL_API_KEY!,
});

await bydel.subscribe({ email: user.email, name: user.name, emailVerified: user.emailVerified });
```

It also has `get`, `update`, `unsubscribe`, `changeEmail` and `delete`. See [the guide](../../guide/08-subscribers-and-signup.md#add-a-checkbox-to-your-own-sign-up-form).

## React Component (`@bydel/client/react`)

```tsx
import { BydelPrompt } from "@bydel/client/react";

export function UpdatePrompt({ bydel }: { bydel: Bydel }) {
  return (
    <BydelPrompt
      client={bydel}
      goodMoment={true}
      onSubscribe={(res) => console.log(res)}
    />
  );
}
```

Or use headless mode via a `children` render prop:

```tsx
<BydelPrompt client={bydel} goodMoment={true}>
  {({ email, setEmail, submit, later, never, error, view }) => (
    /* Render your own UI */
    null
  )}
</BydelPrompt>
```

## API Overview

- `new Bydel(options)` / `await Bydel.create(options)` (for async storage adapters)
- `await bydel.sync({ force?: boolean })`
- `bydel.prompt.shouldAsk({ goodMoment })`
- `bydel.prompt.shown()`
- `await bydel.prompt.subscribe({ email, name?, channel?, topics?, turnstileToken? })`
- `bydel.prompt.later()`
- `bydel.prompt.never()`
- `bydel.settingsOpened()`
- `bydel.canUnsubscribe()` / `await bydel.unsubscribe()`
- `bydel.state()`
- `bydel.config()`
- `bydel.installId()`

### One client per stored state

Create one `Bydel` object per app and share it. In Electron, keep it in the main process and call it from windows over IPC. Browser tabs may share `localStorage`: the client reads it again before it acts, and tabs wait for each other (Web Locks, in all browsers since 2022). Clearing the stored state while the app runs does not reset the client, which writes it back: reload afterwards. Calls to `sync()`, `subscribe()` and `unsubscribe()` wait for each other, and a request without an answer ends after 30 seconds.

After a sign-up `state()` is `pending`, also for an address that is already subscribed. The next `sync()` asks the server, so call it when the person comes back to the app; `sync({ force: true })` asks every time.

### Storage Adapters

- `memoryStorage(initial?)` (`@bydel/client`)
- `localStorageStorage(key?)` / `localStorageAdapter(key?)` (`@bydel/client`)
- `fileStorage(filePath)` (`@bydel/client/node`)
- Custom sync or async `BydelStorage`: `{ get(): string | null | Promise<string | null>; set(val: string): void | Promise<void>; lock?: string }`. Set `lock` to a fixed name if several tabs share the storage.

`fileStorage` writes a new file next to the old one and swaps them, so it needs a folder it may write to; otherwise the state lives only in memory. A symbolic link is replaced by a normal file. A crash at the wrong moment can leave a `.tmp` file, private like the state file.

## License

`@bydel/client` is licensed under the **MIT** License (see [`LICENSE`](./LICENSE)), so apps and websites can embed it freely. The Bydel server itself is licensed under **AGPL-3.0-only**.
