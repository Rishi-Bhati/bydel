package com.bydel.client

import org.junit.AfterClass
import org.junit.Assert.fail
import org.junit.BeforeClass
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.URI
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Conformance test suite running the shared fixtures in `clients/fixtures/`, and the
 * optional ones for what this client offers, against `clients/fake-server/server.mjs` using [HttpUrlConnectionClient].
 */
class ConformanceTest {

    @Test
    fun allSharedFixturesPass() {
        val fixturesDir = File(clientsRoot, "fixtures")
        val files = fixturesDir.listFiles { file ->
            file.isFile && file.name.endsWith(".json") && file.name != "schema.json"
        }.orEmpty().sortedBy { it.name } +
            // Not 08-unsubscribe.json: this client has no unsubscribe().
            File(fixturesDir, "optional/09-signup-token.json")

        assertEquals(8, files.size, "Expected 7 fixture suite files and 1 optional one in ${fixturesDir.path}")

        var total = 0
        val failures = ArrayList<String>()
        val report = ArrayList<String>()

        for (file in files) {
            val suite = JsonParser.parse(file.readText(Charsets.UTF_8)) as JsonValue.Obj
            val suiteName = suite.stringOrNull("suite") ?: file.nameWithoutExtension
            val cases = suite.arrayOrNull("cases")?.items?.map { it as JsonValue.Obj } ?: emptyList()

            for (testCase in cases) {
                total += 1
                val caseId = testCase.stringOrNull("id") ?: "unnamed"
                try {
                    runFixtureCase(testCase)
                    report.add("ok   $suiteName/$caseId")
                } catch (err: Throwable) {
                    val msg = "$suiteName/$caseId: ${err.message ?: err.javaClass.simpleName}"
                    report.add("FAIL $msg")
                    failures.add(msg)
                }
            }
        }

        println(report.joinToString("\n"))
        println("${total - failures.size}/$total fixture cases passed across ${files.size} suites.")

        assertTrue(total >= 50, "Expected at least 50 shared fixtures, found $total")
        if (failures.isNotEmpty()) {
            fail("${failures.size} of $total fixture cases failed:\n${failures.joinToString("\n")}")
        }
    }

    private fun runFixtureCase(testCase: JsonValue.Obj) {
        val caseId = testCase.stringOrNull("id") ?: "unnamed"
        val http = HttpUrlConnectionClient()

        // 1. Resolve logical project origin and rewrite matching fixture URLs to the fake server.
        val clientObj = testCase.objectOrNull("client") ?: error("$caseId: missing client object")
        val rawProjectUrl = clientObj.stringOrNull("projectUrl") ?: error("$caseId: missing projectUrl")
        val rawOrigin = originOf(rawProjectUrl)
        val rewrittenProjectUrl = rewriteProjectUrl(rawProjectUrl, serverBaseUrl)

        val rawServerResponses = testCase.arrayOrNull("server") ?: JsonValue.Arr(emptyList())
        val serverResponses = rewriteMatchingOrigin(rawServerResponses, rawOrigin, serverBaseUrl) as JsonValue.Arr
        val scriptRes = http.execute(
            BydelHttpRequest(
                method = HttpMethod.POST,
                url = "$serverBaseUrl/__control/script",
                headers = mapOf("Content-Type" to "application/json"),
                body = jsonObjectOf("responses" to serverResponses).toJsonString(),
            ),
        )
        assertEquals(200, scriptRes.status, "$caseId: /__control/script failed")

        // 2. Construct the client from fixture settings.
        val platform = clientObj.stringOrNull("platform") ?: "unknown"
        val version = clientObj.stringOrNull("version")
        val buildChannel = BuildChannel.fromWire(clientObj.stringOrNull("buildChannel"))
        val events = clientObj.boolOrNull("events") ?: true
        val rngVal = clientObj.doubleOrNull("rng") ?: 0.5
        val generatedInstallId = clientObj.stringOrNull("generatedInstallId")
            ?: "00000000-0000-4000-8000-000000000000"
        val origin = clientObj.stringOrNull("origin")

        val initialRaw = when (val initStorage = testCase["initialStorage"]) {
            null, JsonValue.Null -> null
            is JsonValue.Str -> initStorage.value
            else -> initStorage.toJsonString()
        }
        val storage = MemoryStorage(initialRaw)

        val clockStr = testCase.stringOrNull("clock") ?: error("$caseId: missing clock")
        val clockMs = AtomicLong(Time.parseIso(clockStr) ?: error("$caseId: invalid clock $clockStr"))
        val openedUrls = ArrayList<String>()

        val client = Bydel(
            BydelConfig(
                projectUrl = rewrittenProjectUrl,
                platform = platform,
                version = version,
                buildChannel = buildChannel,
                storage = storage,
                events = events,
                openUrl = { url -> openedUrls.add(url) },
                http = http,
                clock = { clockMs.get() },
                rng = { rngVal },
                uuid = { generatedInstallId },
                origin = origin,
            ),
        )

        // 3. Execute steps in order.
        val rawSteps = testCase.arrayOrNull("steps") ?: JsonValue.Arr(emptyList())
        val steps = (rewriteMatchingOrigin(rawSteps, rawOrigin, serverBaseUrl) as JsonValue.Arr).items.map { it as JsonValue.Obj }
        steps.forEachIndexed { index, step ->
            val call = step.stringOrNull("call") ?: error("$caseId: step $index missing call")
            val args = step.objectOrNull("args")
            val actual: JsonValue? = when (call) {
                "state" -> JsonValue.Str(client.state().wireValue)
                "installId" -> JsonValue.Str(client.installId())
                "config" -> client.config()?.toJson() ?: JsonValue.Null
                "shouldAsk" -> JsonValue.Bool(client.prompt.shouldAsk(args?.boolOrNull("goodMoment") ?: false))
                "shown" -> {
                    client.prompt.shown()
                    null
                }
                "later" -> {
                    client.prompt.later()
                    null
                }
                "never" -> {
                    client.prompt.never()
                    null
                }
                "settingsOpened" -> {
                    client.settingsOpened()
                    null
                }
                "subscribe" -> subscribeResultToJson(client.prompt.subscribe(parseSubscribeParams(args)))
                "sync" -> syncResultToJson(client.sync(force = args?.boolOrNull("force") ?: false))
                "advanceClockMs" -> {
                    val delta = args?.longOrNull("ms") ?: error("$caseId: advanceClockMs missing ms")
                    clockMs.addAndGet(delta)
                    null
                }
                "setClock" -> {
                    val newClock = args?.stringOrNull("clock")
                        ?.let { Time.parseIso(it) }
                        ?: args?.longOrNull("ms")
                        ?: error("$caseId: setClock missing clock/ms")
                    clockMs.set(newClock)
                    null
                }
                else -> error("$caseId: unknown step call '$call'")
            }

            if (step.fields.containsKey("expect")) {
                val expected = step["expect"]!!
                assertSubset(actual ?: JsonValue.Null, expected, "$caseId step#$index ($call)")
                if (
                    call == "subscribe" &&
                    expected is JsonValue.Obj &&
                    expected.stringOrNull("error") == "challenge_required" &&
                    !expected.fields.containsKey("challengeUrl")
                ) {
                    val actUrl = (actual as? JsonValue.Obj)?.get("challengeUrl")
                    assertEquals(null, actUrl, "$caseId step#$index challengeUrl must be absent")
                }
            }
        }

        // 4. Verify recorded HTTP requests.
        val reqRes = http.execute(
            BydelHttpRequest(method = HttpMethod.GET, url = "$serverBaseUrl/__control/requests"),
        )
        assertEquals(200, reqRes.status, "$caseId: /__control/requests failed")
        val recordedObj = JsonParser.parseObjectOrNull(reqRes.bodyText)
            ?: error("$caseId: invalid /__control/requests body")
        val recordedRequests = recordedObj.arrayOrNull("requests")?.items?.map { it as JsonValue.Obj } ?: emptyList()
        val expectedRequests = testCase.arrayOrNull("expectRequests")?.items?.map { it as JsonValue.Obj } ?: emptyList()

        assertEquals(expectedRequests.size, recordedRequests.size, "$caseId: request count mismatch")
        expectedRequests.forEachIndexed { idx, expectedReq ->
            val actualReq = recordedRequests[idx]
            assertEquals(expectedReq.stringOrNull("method"), actualReq.stringOrNull("method"), "$caseId req#$idx method")
            assertEquals(expectedReq.stringOrNull("path"), actualReq.stringOrNull("path"), "$caseId req#$idx path")

            expectedReq.objectOrNull("headersSubset")?.let { expHeaders ->
                val actHeaders = actualReq.objectOrNull("headers") ?: error("$caseId req#$idx missing recorded headers")
                for ((k, v) in expHeaders.fields) {
                    val actVal = actHeaders[k.lowercase()] ?: JsonValue.Null
                    assertEquals(v, actVal, "$caseId req#$idx header $k")
                }
            }

            expectedReq["bodySubset"]?.let { bodySubset ->
                assertSubset(actualReq["body"] ?: JsonValue.Null, bodySubset, "$caseId req#$idx body")
            }

            expectedReq.arrayOrNull("bodyAbsentKeys")?.items?.forEach { keyVal ->
                val key = (keyVal as JsonValue.Str).value
                val bodyObj = actualReq.objectOrNull("body")
                val present = bodyObj != null && bodyObj.fields.containsKey(key)
                assertEquals(false, present, "$caseId req#$idx body must omit '$key'")
            }
        }

        // 5. Verify openUrl calls when specified.
        testCase.arrayOrNull("expectOpenUrls")?.let { expectedOpenUrls ->
            val expectedList = expectedOpenUrls.items.map { rewriteOriginStr((it as JsonValue.Str).value, rawOrigin, serverBaseUrl) }
            assertEquals(expectedList, openedUrls, "$caseId: openUrl mismatch")
        }

        // 6. Verify final persisted storage.
        val rawFinal = storage.snapshot() ?: error("$caseId: client persisted nothing")
        val finalJson = JsonParser.parseObjectOrNull(rawFinal)
            ?: error("$caseId: persisted storage is not a JSON object")
        val queue = finalJson.arrayOrNull("queue")?.items?.map { it as JsonValue.Obj } ?: emptyList()
        val expectedStorage = testCase.objectOrNull("expectFinalStorage")
            ?: error("$caseId: missing expectFinalStorage")

        for ((key, expectedVal) in expectedStorage.fields) {
            when (key) {
                "has_config" -> {
                    val actualHasConfig = finalJson["config"] != null && finalJson["config"] != JsonValue.Null
                    assertEquals(expectedVal, JsonValue.Bool(actualHasConfig), "$caseId: finalStorage.has_config")
                }
                "queue_length" -> {
                    assertEquals(expectedVal, JsonValue.Num.of(queue.size), "$caseId: finalStorage.queue_length")
                }
                "queue_kinds" -> {
                    val actualKinds = JsonValue.Arr(queue.map { it["kind"] ?: JsonValue.Null })
                    assertEquals(expectedVal, actualKinds, "$caseId: finalStorage.queue_kinds")
                }
                "queue_head" -> {
                    assertTrue(queue.isNotEmpty(), "$caseId: queue_head requires non-empty queue")
                    val head = queue.first()
                    val expHead = expectedVal as JsonValue.Obj
                    for ((field, expFieldVal) in expHead.fields) {
                        if (field == "payloadSubset") {
                            assertSubset(head["payload"] ?: JsonValue.Null, expFieldVal, "$caseId: queue_head.payload")
                        } else {
                            assertEquals(expFieldVal, head[field] ?: JsonValue.Null, "$caseId: queue_head.$field")
                        }
                    }
                }
                else -> {
                    assertSubset(finalJson[key] ?: JsonValue.Null, expectedVal, "$caseId: finalStorage.$key")
                }
            }
        }
    }

    private fun parseSubscribeParams(args: JsonValue.Obj?): SubscribeParams {
        val email = args?.stringOrNull("email") ?: ""
        val name = args?.stringOrNull("name")
        val channel = args?.stringOrNull("channel")
        val topics = args?.arrayOrNull("topics")?.items?.mapNotNull { (it as? JsonValue.Str)?.value }
        val turnstileToken = args?.stringOrNull("turnstileToken")
        return SubscribeParams(
            email = email,
            name = name,
            channel = channel,
            topics = topics,
            turnstileToken = turnstileToken,
        )
    }

    private fun subscribeResultToJson(result: SubscribeResult): JsonValue.Obj = when (result) {
        is SubscribeResult.Success -> jsonObjectOf(
            "ok" to JsonValue.Bool(true),
            "next" to JsonValue.Str(result.next.wireValue),
            "queued" to JsonValue.Bool(false),
        )
        is SubscribeResult.Queued -> jsonObjectOf(
            "ok" to JsonValue.Bool(true),
            "next" to JsonValue.Str("queued"),
            "queued" to JsonValue.Bool(true),
        )
        is SubscribeResult.ChallengeRequired -> {
            val map = LinkedHashMap<String, JsonValue>()
            map["ok"] = JsonValue.Bool(false)
            map["error"] = JsonValue.Str("challenge_required")
            if (result.challengeUrl != null) map["challengeUrl"] = JsonValue.Str(result.challengeUrl)
            JsonValue.Obj(map)
        }
        is SubscribeResult.Error -> {
            val map = LinkedHashMap<String, JsonValue>()
            map["ok"] = JsonValue.Bool(false)
            map["error"] = JsonValue.Str(result.error)
            if (result.retryAfter != null) map["retryAfter"] = JsonValue.Num.of(result.retryAfter)
            JsonValue.Obj(map)
        }
    }

    private fun syncResultToJson(result: SyncResult): JsonValue.Obj = jsonObjectOf(
        "ok" to JsonValue.Bool(result.ok),
        "synced" to JsonValue.Bool(result.synced),
        "flushed" to JsonValue.Num.of(result.flushed),
        "remaining" to JsonValue.Num.of(result.remaining),
    )

    private fun assertSubset(actual: JsonValue, expected: JsonValue, label: String) {
        when (expected) {
            is JsonValue.Obj -> {
                assertTrue(actual is JsonValue.Obj, "$label: expected object, got $actual")
                for ((k, v) in expected.fields) {
                    assertSubset(actual[k] ?: JsonValue.Null, v, "$label.$k")
                }
            }
            is JsonValue.Arr -> {
                assertTrue(actual is JsonValue.Arr, "$label: expected array, got $actual")
                assertEquals(expected.items.size, actual.items.size, "$label: array length mismatch")
                expected.items.forEachIndexed { idx, expItem ->
                    assertSubset(actual.items[idx], expItem, "$label[$idx]")
                }
            }
            is JsonValue.Num -> {
                assertTrue(actual is JsonValue.Num, "$label: expected number, got $actual")
                val expD = expected.asDouble()
                val actD = actual.asDouble()
                if (expD != null && actD != null) {
                    assertEquals(expD, actD, 1e-9, "$label: number mismatch")
                } else {
                    assertEquals(expected, actual, "$label: number mismatch")
                }
            }
            else -> assertEquals(expected, actual, "$label: value mismatch")
        }
    }

    private fun originOf(projectUrl: String): String {
        val uri = URI.create(projectUrl)
        val portPart = if (uri.port != -1) ":${uri.port}" else ""
        return "${uri.scheme}://${uri.host}$portPart"
    }

    private fun rewriteOriginStr(value: String, rawOrigin: String, targetOrigin: String): String {
        if (value == rawOrigin) return targetOrigin
        if (
            value.startsWith("$rawOrigin/") ||
            value.startsWith("$rawOrigin?") ||
            value.startsWith("$rawOrigin#")
        ) {
            return "$targetOrigin${value.substring(rawOrigin.length)}"
        }
        return value
    }

    private fun rewriteMatchingOrigin(value: JsonValue, rawOrigin: String, targetOrigin: String): JsonValue = when (value) {
        is JsonValue.Str -> JsonValue.Str(rewriteOriginStr(value.value, rawOrigin, targetOrigin))
        is JsonValue.Arr -> JsonValue.Arr(value.items.map { rewriteMatchingOrigin(it, rawOrigin, targetOrigin) })
        is JsonValue.Obj -> JsonValue.Obj(value.fields.mapValues { (_, v) -> rewriteMatchingOrigin(v, rawOrigin, targetOrigin) })
        else -> value
    }

    private fun rewriteProjectUrl(projectUrl: String, baseUrl: String): String {
        val uri = URI.create(projectUrl)
        val path = uri.rawPath?.takeIf { it != "/" } ?: ""
        return "$baseUrl$path"
    }

    companion object {
        private lateinit var clientsRoot: File
        private lateinit var serverProcess: Process
        private lateinit var serverBaseUrl: String

        @JvmStatic
        @BeforeClass
        fun startFakeServer() {
            // Allow OpenJDK HttpURLConnection to send the Origin header for CORS/origin fixtures.
            System.setProperty("sun.net.http.allowRestrictedHeaders", "true")
            clientsRoot = findClientsRoot()
            val serverScript = File(clientsRoot, "fake-server/server.mjs")
            val proc = ProcessBuilder("node", serverScript.absolutePath, "--port", "0")
                .redirectErrorStream(false)
                .start()
            serverProcess = proc

            val reader = BufferedReader(InputStreamReader(proc.inputStream, Charsets.UTF_8))
            var readyLine: String? = null
            val deadline = System.currentTimeMillis() + 5_000L
            while (System.currentTimeMillis() < deadline) {
                val line = reader.readLine() ?: break
                if (line.startsWith("READY ")) {
                    readyLine = line
                    break
                }
            }
            if (readyLine == null) {
                val errOut = proc.errorStream.bufferedReader(Charsets.UTF_8).readText()
                proc.destroyForcibly()
                error("Fake server failed to start: $errOut")
            }
            serverBaseUrl = readyLine.removePrefix("READY ").trim()
        }

        @JvmStatic
        @AfterClass
        fun stopFakeServer() {
            if (!::serverProcess.isInitialized) return
            serverProcess.destroy()
            if (!serverProcess.waitFor(2, TimeUnit.SECONDS)) {
                serverProcess.destroyForcibly()
            }
        }

        private fun findClientsRoot(): File {
            var dir: File? = File(".").absoluteFile
            while (dir != null) {
                val candidate = if (dir.name == "clients") dir else File(dir, "clients")
                if (File(candidate, "fixtures/schema.json").isFile && File(candidate, "fake-server/server.mjs").isFile) {
                    return candidate
                }
                dir = dir.parentFile
            }
            error("Could not locate clients/ directory from ${File(".").absolutePath}")
        }
    }
}
