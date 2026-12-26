# Client SDKs and embed script

Bydel ships official client libraries for TypeScript/JavaScript, Rust and Kotlin/Android, plus a drop-in embed script for any website. All three SDKs implement the same state machine, storage format, offline queue and privacy rules, so your app only has to draw its own UI.

## What every SDK handles for you

- **Prompt state machine**: `not_asked`, `later`, `never`, `pending` and `subscribed`.
- **Server-driven timing**: honours the project's `prompt_policy` (`first_ask_after_days`, `reask_after_days`, `max_asks`) and public signup switch.
- **Daily config sync**: `sync()` refreshes `GET /v1/config` (and `POST /v1/status` while pending or subscribed) at most once every 24 hours using `ETag`, with clock-skew safety.
- **Offline queue and backoff**: queues failed signups and events (up to 50 items) and retries with exponential backoff (`min(24h, 60s * 2^(attempt-1))`), `Retry-After` and jitter, dropping after 10 attempts.
- **Bot-check handoff**: when the server returns `403 challenge_required`, opens `challenge_url` in a browser so the user can complete Turnstile.
- **Privacy by design**: generates a random local UUID v4 `install_id` (never a hardware or account id), lets you disable anonymous funnel events (`prompt_shown`, `prompt_deferred`, `prompt_never`, `settings_opened`), and drops email addresses from local storage as soon as the server accepts the signup.

## TypeScript and JavaScript (`@bydel/client`)

Zero runtime dependencies (~4.6 KB gzipped core ESM), MIT licensed. Works in browsers, Electron and Node.js, with an optional React component.

### Install

```bash
npm install @bydel/client
```

Or build from a checkout:

```bash
npm --prefix clients/typescript run build
# then depend on it locally, e.g. "@bydel/client": "file:../bydel/clients/typescript"
```

### Browser usage

```ts
import { Bydel, localStorageStorage } from "@bydel/client";

const bydel = new Bydel({
  projectUrl: "https://mail.example.com/p/news",
  platform: "website",
  storage: localStorageStorage(),
});

await bydel.sync();

if (bydel.prompt.shouldAsk({ goodMoment: true })) {
  bydel.prompt.shown();
}

const result = await bydel.prompt.subscribe({
  email: "reader@example.com",
  name: "Sam",
});
```

### Node.js and Electron

Use `fileStorage(path)` from `@bydel/client/node` and pass `openUrl` (for example Electron's `shell.openExternal`) to handle `challenge_required`:

```ts
import { Bydel } from "@bydel/client";
import { fileStorage } from "@bydel/client/node";

const bydel = new Bydel({
  projectUrl: "https://mail.example.com/p/news",
  platform: "linux",
  version: "1.4.0",
  buildChannel: "stable",
  storage: fileStorage("bydel-state.json"),
  openUrl: (url) => {
    // Open url in the user's browser
  },
});

await bydel.sync();
```

### Unsubscribe from the app

```ts
if (bydel.canUnsubscribe()) {
  const result = await bydel.unsubscribe();
  if (result.ok) showMessage("You are unsubscribed.");
  else if (result.error === "signup_uncertain")
    showMessage("We stopped your sign-up. If you still get an email, use the unsubscribe link in it.");
  else showError("Could not unsubscribe. Check your connection and try again.");
} else {
  // Signed up in the browser or before this was added: point to the link in any email.
}
```

This ends the signup the app made, confirmed or not, without asking for the address. It comes after `@bydel/client` 0.2.0, so build it from a checkout for now. The Rust and Kotlin clients do not have it yet. To unsubscribe there, call [`POST {p}/v1/unsubscribe`](08-subscribers-and-signup.md#let-people-unsubscribe-from-your-app) yourself.

`signup_uncertain` means that a signup from this app never got an answer, for example because the connection dropped. The client no longer sends it, but it may have arrived, and then only the link in the email ends it.

### Signing up again

Create one client object per app and share it: two that keep their own copy of the same stored state overwrite each other's token. In Electron, keep it in the main process. Browser tabs may share `localStorage`.

All three clients store the token of the last signup and send it when the same app signs up again, so an existing subscription stays `subscribed`, and a signup that waits for its click goes on waiting for the email already sent. This comes after `@bydel/client` 0.2.0 and after 0.1.0 of the Rust and Kotlin clients, so build from a checkout for now. Older versions read `pending` after signing up the same address again until the person clicks the link in their email, and after signing up twice within a day they keep reading `pending`, although the click does subscribe the person.

### React (`@bydel/client/react`)

`<BydelPrompt>` renders an accessible, keyboard-usable prompt (or accepts a `children` render prop for headless styling):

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

## Rust (`bydel-client`)

Requires Rust 1.75 or newer, MIT licensed. Has no required HTTP dependency; enable the optional `ureq` feature for a built-in blocking transport, or implement the single-method `HttpClient` trait for your own stack (such as `reqwest`).

### Install

```toml
[dependencies]
bydel-client = { version = "0.1", features = ["ureq"] }
```

Not yet published to crates.io — use a local path dependency from a checkout:

```toml
[dependencies]
bydel-client = { path = "../bydel/clients/rust", features = ["ureq"] }
```

### Usage

```rust
use bydel_client::{BuildChannel, Bydel, FileStorage, SubscribeParams, SubscribeResult, UreqClient};

let mut bydel = Bydel::builder()
    .project_url("https://mail.example.com/p/news")
    .platform("linux")
    .version("1.4.0")
    .build_channel(BuildChannel::Stable)
    .storage(FileStorage::new(app_data_dir.join("bydel.json")))
    .http(UreqClient::new())
    .build();

bydel.sync();

if bydel.prompt().should_ask(true) {
    bydel.prompt().shown();
}

match bydel.prompt().subscribe(SubscribeParams::new("reader@example.com")) {
    SubscribeResult::Success { next } => {
        // CheckEmail or Done
    }
    SubscribeResult::Queued => {
        // Offline or retryable error; flushed on next sync()
    }
    SubscribeResult::ChallengeRequired { challenge_url } => {
        // Open challenge_url in a browser, then call bydel.sync_force()
    }
    SubscribeResult::Error { error, .. } => {
        // Permanent rejection (for example invalid_email or signup_closed)
    }
}
```

Disable anonymous funnel events with `.events(false)` on the builder.

## Kotlin and Android (`bydel-client`)

Zero external runtime dependencies, MIT licensed. Ships two modules via JitPack:

- `bydel-client` (`:core`): pure JVM / Kotlin stdlib (`Bydel`, `HttpUrlConnectionClient`, `FileStorage`, `MemoryStorage`).
- `bydel-client-android` (`:android`, `minSdk 21`): adds `SharedPreferencesStorage`, `BydelAndroid.create`, and browser handoff for `challenge_required`.

### Install (Gradle / JitPack)

Add JitPack to `settings.gradle.kts`, then add the dependency using a `kotlin-v<semver>` tag:

```kotlin
dependencies {
    implementation("com.github.Rishi-Bhati.bydel:bydel-client-android:kotlin-v0.1.0")
    // or pure JVM / Desktop Kotlin:
    // implementation("com.github.Rishi-Bhati.bydel:bydel-client:kotlin-v0.1.0")
}
```

Not yet published to JitPack (no `kotlin-v*` release tag yet) — include it from a local checkout in `settings.gradle.kts` (keep the dependency line above; the substitution maps it to the local modules):

```kotlin
includeBuild("../bydel/clients/kotlin") {
    dependencySubstitution {
        substitute(module("com.github.Rishi-Bhati.bydel:bydel-client-android")).using(project(":android"))
        substitute(module("com.github.Rishi-Bhati.bydel:bydel-client")).using(project(":core"))
    }
}
```

Ensure `AndroidManifest.xml` declares `<uses-permission android:name="android.permission.INTERNET" />`.

### Android usage

```kotlin
import com.bydel.client.BuildChannel
import com.bydel.client.BydelAndroid
import com.bydel.client.SubscribeParams
import com.bydel.client.SubscribeResult

val bydel = BydelAndroid.create(
    context = applicationContext,
    projectUrl = "https://mail.example.com/p/news",
    buildChannel = BuildChannel.STABLE,
)

// Run sync() and subscribe() off the main thread (for example Dispatchers.IO):
bydel.sync()

if (bydel.prompt.shouldAsk(goodMoment = true)) {
    bydel.prompt.shown()
}

when (val result = bydel.prompt.subscribe(SubscribeParams(email = "reader@example.com"))) {
    is SubscribeResult.Success -> { /* CHECK_EMAIL or DONE */ }
    SubscribeResult.Queued -> { /* Retried on next sync() */ }
    is SubscribeResult.ChallengeRequired -> { /* Browser opens automatically; call sync(force = true) on resume */ }
    is SubscribeResult.Error -> { /* Permanent error */ }
}
```

## On your server: `BydelServer`

For products that already have their own sign-up and login. Needs `@bydel/client` 0.2 or later and an API key with the **Subscribers** permission. It refuses to run in a browser.

```ts
import { BydelServer, BydelServerError } from "@bydel/client/server";

const bydel = new BydelServer({
  projectUrl: "https://mail.example.com/p/news",
  apiKey: process.env.BYDEL_API_KEY!,
});

// The person ticked the newsletter box in your sign-up form:
try {
  const { next } = await bydel.subscribe({
    email: user.email,
    name: user.name,
    emailVerified: user.emailVerified,
    consentVersion: "signup-checkbox-1",
  });
} catch (err) {
  if (err instanceof BydelServerError) console.error(err.code, err.status);
}

// In your account settings:
const person = await bydel.get(user.email); // null when not on the list
await bydel.update({ email: user.email, topics: ["updates"] });
await bydel.unsubscribe(user.email);
await bydel.changeEmail(oldEmail, newEmail); // only for an address you have verified
await bydel.delete(user.email);
```

Calls give up after 10 seconds (`timeoutMs`). What each one does, and the confirmation rules, are in [Add a checkbox to your own sign-up form](08-subscribers-and-signup.md#add-a-checkbox-to-your-own-sign-up-form).

## Embed script

For any website where you want a signup form without installing a package, add the embed script hosted by your Bydel instance:

```html
<script src="https://mail.example.com/p/news/embed/v1.js" defer></script>
<div data-bydel-form></div>
```

The script renders inside a Shadow DOM (so your site's CSS cannot break it), supports `data-theme`, `data-name="off"`, `data-topics="off"`, `data-channel="off"`, `data-brand="off"`, `data-platform`, `data-source` and `data-project-url`, and can be styled with `--bydel-accent`, `--bydel-radius` and `--bydel-font`. You can also enhance your own `<form data-bydel>` with progressive enhancement.

Remember to add your website's origin (for example `https://www.example.com`) under **Project → Integrate → Allowed websites**. Full embed options and examples are in [Subscribers and signup forms](08-subscribers-and-signup.md#embed-script).
