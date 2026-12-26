# bydel-client (Kotlin & Android)

Kotlin and Android client library for Bydel's public API v1. It holds the rules
of the in-app subscribe prompt so your app only draws its own UI: ask once at a
good moment, "Maybe later" with one re-ask, "Don't ask again", offline queueing
with exponential backoff, and anonymous funnel events.

It implements [`../SPEC.md`](../SPEC.md) and passes all required conformance
fixtures in [`../fixtures`](../fixtures) against [`../fake-server/server.mjs`](../fake-server/server.mjs).
Of the optional suites it passes `09-signup-token.json`; it has no `unsubscribe()`
(`08-unsubscribe.json`).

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

### Keep the stored state out of backups

Unless your app opts out, Android's Auto Backup and phone-to-phone transfer copy
its `SharedPreferences`, and with them Bydel's state: the `install_id` and the
`signup_token` of the last sign-up. Two phones would then count as one install, so
a sign-up on one changes what the other shows, and the token would leave the
device. We recommend excluding the file. A new phone then starts as a new install
and may show the prompt again.

`res/xml/data_extraction_rules.xml` (Android 12 and newer):

```xml
<data-extraction-rules>
    <cloud-backup>
        <exclude domain="sharedpref" path="bydel.xml" />
    </cloud-backup>
    <device-transfer>
        <exclude domain="sharedpref" path="bydel.xml" />
    </device-transfer>
</data-extraction-rules>
```

`res/xml/backup_rules.xml` (Android 11 and older):

```xml
<full-backup-content>
    <exclude domain="sharedpref" path="bydel.xml" />
</full-backup-content>
```

In `AndroidManifest.xml`:

```xml
<application
    android:dataExtractionRules="@xml/data_extraction_rules"
    android:fullBackupContent="@xml/backup_rules">
```

If your app has such rules already, add the `<exclude>` lines to them. With your
own `prefsName`, the file is `<prefsName>.xml`. On Android 12 and newer,
`android:allowBackup="false"` alone may not stop a phone-to-phone transfer.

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
- `FileStorage(file)` (`:core`, atomic temp-file + move writes, readable only by the user running the app)
- `MemoryStorage(initial = null)` (`:core`, thread-safe in-memory storage)
- Custom `BydelStorage` (`get(): String?`, `set(value: String)`)
- Use one `Bydel` client per stored state. Two clients or two processes on the same storage overwrite each other's `signup_token`, and signing up again then reads `pending`.
- `HttpUrlConnectionClient` (default) or custom `BydelHttpClient` (`execute(request): BydelHttpResponse`)

## Privacy

- `events = false` disables all `POST /v1/events` requests and prevents events from being queued.
- `install_id` is a locally generated random UUID v4 via `SecureRandom` — never derived from device, hardware, or account identifiers.
- Email addresses are never stored at rest except temporarily inside an undelivered offline `subscribe` queue item, which is removed on success or drop.
- The `signup_token` of the last sign-up is stored next to `install_id` and sent only with the next sign-up, so that signing up the same address again keeps the subscription. The client never logs it, and `BydelHttpRequest` and `BydelHttpResponse` leave their bodies out of `toString()`. In a custom `BydelHttpClient`, do not log bodies.

## Development & Tests

Requires Java 11+ (tested on JDK 21) and Node.js 20+ on `PATH` for the shared
fake-server conformance suite:

```sh
cd clients/kotlin
gradle :core:test :android:testDebugUnitTest :android:assembleRelease
```

## License

MIT License. See [`LICENSE`](./LICENSE). The Bydel server itself is licensed under AGPL-3.0-only.
