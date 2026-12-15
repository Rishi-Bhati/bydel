# bydel-client (Kotlin & Android)

Kotlin and Android client library for Bydel's public API v1. It holds the rules
of the in-app subscribe prompt so your app only draws its own UI: ask once at a
good moment, "Maybe later" with one re-ask, "Don't ask again", offline queueing
with exponential backoff, and anonymous funnel events.

It implements [`../SPEC.md`](../SPEC.md) and passes all 50 shared conformance
fixtures in [`../fixtures`](../fixtures) against [`../fake-server/server.mjs`](../fake-server/server.mjs).

## Modules

| Module | Artifact | Dependencies | What it includes |
|---|---|---|---|
| `:core` | `bydel-client` | Kotlin stdlib only | `Bydel`, state machine, offline queue, `HttpUrlConnectionClient`, `MemoryStorage`, `FileStorage`, ISO-8601 UTC & RFC 8259 JSON engine |
| `:android` | `bydel-client-android` | `:core` + Android SDK (`minSdk 21`) | `SharedPreferencesStorage`, `BydelAndroid.openChallengeUrl`, `BydelAndroid.create` |

Zero external runtime dependencies: HTTP uses `java.net.HttpURLConnection`
(built into Android and the JVM) and JSON/time handling is self-contained.

## Install (JitPack)

Add the JitPack repository in `settings.gradle.kts`:

```kotlin
dependencyResolutionManagement {
    repositories {
        mavenCentral()
        maven { url = uri("https://jitpack.io") }
    }
}
```

Then add the Android library dependency (or `:core` for non-Android JVM apps), using a `kotlin-v<semver>` release tag:

```kotlin
dependencies {
    implementation("com.github.Rishi-Bhati.bydel:bydel-client-android:kotlin-v0.1.0")
    // or pure JVM / Desktop Kotlin:
    // implementation("com.github.Rishi-Bhati.bydel:bydel-client:kotlin-v0.1.0")
}
```

> Not yet published to JitPack (no `kotlin-v*` release tag yet) — include it from a local checkout in `settings.gradle.kts` (keep the dependency line above; the substitution maps it to the local modules):

```kotlin
includeBuild("../bydel/clients/kotlin") {
    dependencySubstitution {
        substitute(module("com.github.Rishi-Bhati.bydel:bydel-client-android")).using(project(":android"))
        substitute(module("com.github.Rishi-Bhati.bydel:bydel-client")).using(project(":core"))
    }
}
```

Make sure your Android app declares `INTERNET` permission in `AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.INTERNET" />
```

## Quick Start (Android)

```kotlin
import com.bydel.client.BuildChannel
import com.bydel.client.BydelAndroid
import com.bydel.client.SubscribeParams
import com.bydel.client.SubscribeResult

// Initialize once (e.g. in Application or a repository)
val bydel = BydelAndroid.create(
    context = applicationContext,
    projectUrl = "https://news.example.com", // or "https://bydel.example.com/p/example"
    buildChannel = BuildChannel.STABLE,
)

// On a background thread / Dispatchers.IO at startup or when coming back online:
bydel.sync()

// On UI at a calm moment:
if (bydel.prompt.shouldAsk(goodMoment = true)) {
    bydel.prompt.shown()
    showYourPromptDialog()
}

// Handle button taps (run subscribe on a background thread):
when (val result = bydel.prompt.subscribe(SubscribeParams(email = "user@example.com"))) {
    is SubscribeResult.Success -> {
        // result.next is SubscribeNext.CHECK_EMAIL or SubscribeNext.DONE
    }
    SubscribeResult.Queued -> {
        // Offline or retryable server error; flushed automatically on next sync()
    }
    is SubscribeResult.ChallengeRequired -> {
        // BydelAndroid already opens challengeUrl in the browser; call sync(force = true) on resume
    }
    is SubscribeResult.Error -> {
        // Permanent rejection (e.g. "invalid_email", "signup_closed")
    }
}
```

## Quick Start (Pure JVM / Desktop Kotlin)

```kotlin
import com.bydel.client.BuildChannel
import com.bydel.client.Bydel
import com.bydel.client.BydelConfig
import com.bydel.client.FileStorage
import java.io.File

val bydel = Bydel(
    BydelConfig(
        projectUrl = "https://news.example.com",
        platform = "linux",
        version = "1.0.0",
        buildChannel = BuildChannel.STABLE,
        storage = FileStorage(File("/path/to/app-data/bydel.json")),
    ),
)

bydel.sync()
if (bydel.prompt.shouldAsk(goodMoment = true)) {
    bydel.prompt.shown()
}
```

## API Overview

- `Bydel(config)` / `Bydel.builder()` / `BydelAndroid.create(context, projectUrl, ...)`
- `bydel.sync(force = false)` / `bydel.syncForce()` -> `SyncResult(ok, synced, flushed, remaining, error)`
- `bydel.prompt.shouldAsk(goodMoment)` -> `Boolean`
- `bydel.prompt.shown()`
- `bydel.prompt.later()`
- `bydel.prompt.never()`
- `bydel.prompt.subscribe(params)` -> `SubscribeResult` (`Success`, `Queued`, `ChallengeRequired`, `Error`)
- `bydel.settingsOpened()`
- `bydel.state()` -> `PromptState` (`NOT_ASKED`, `LATER`, `NEVER`, `PENDING`, `SUBSCRIBED`)
- `bydel.config()` -> `ProjectConfig?`
- `bydel.installId()` -> `String`

### Storage & HTTP Adapters

- `SharedPreferencesStorage(context, prefsName = "bydel", key = "bydel_state")` (`:android`)
- `FileStorage(file)` (`:core`, atomic temp-file + move writes)
- `MemoryStorage(initial = null)` (`:core`, thread-safe in-memory storage)
- Custom `BydelStorage` (`get(): String?`, `set(value: String)`)
- `HttpUrlConnectionClient` (default) or custom `BydelHttpClient` (`execute(request): BydelHttpResponse`)

## Privacy

- `events = false` disables all `POST /v1/events` requests and prevents events from being queued.
- `install_id` is a locally generated random UUID v4 via `SecureRandom` — never derived from device, hardware, or account identifiers.
- Email addresses are never stored at rest except temporarily inside an undelivered offline `subscribe` queue item, which is removed on success or drop.

## Development & Tests

Requires Java 11+ (tested on JDK 21) and Node.js 20+ on `PATH` for the shared
fake-server conformance suite:

```sh
cd clients/kotlin
gradle :core:test :android:assembleRelease
```

## License

MIT License. See [`LICENSE`](./LICENSE). The Bydel server itself is licensed under AGPL-3.0-only.
