package com.bydel.client

import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class UnitTest {

    @Test
    fun timeParseAndFormatRoundTrips() {
        val samples = listOf(
            "1970-01-01T00:00:00.000Z",
            "1969-12-31T23:59:59.999Z",
            "2026-06-01T12:00:05.123Z",
            "2100-12-31T23:59:59.000Z",
        )
        for (sample in samples) {
            val ms = Time.parseIso(sample)
            assertNotNull(ms, "Expected valid timestamp for $sample")
            assertEquals(sample, Time.formatIso(ms))
        }
        assertEquals(0L, Time.parseIso("1970-01-01T00:00:00Z"))
        assertEquals(Time.parseIso("2026-06-01T12:00:00Z"), Time.parseIso("2026-06-01T14:00:00+02:00"))
        assertEquals(Time.parseIso("2026-06-01T12:00:00Z"), Time.parseIso("2026-06-01T10:00:00-0200"))
        assertNull(Time.parseIso("not-a-date"))
        assertNull(Time.parseIso("2026-02-30T00:00:00.000Z"))
        assertNull(Time.parseIso("2026-13-01T00:00:00.000Z"))
    }

    @Test
    fun jsonRoundTripsAndRejectsMalformed() {
        val raw = """{"str":"hello \"world\"\n\t\\","num":42,"dec":0.5,"flag":true,"nil":null,"arr":[1,2,3],"obj":{"k":"v"}}"""
        val parsed = JsonParser.parse(raw) as JsonValue.Obj
        assertEquals("hello \"world\"\n\t\\", parsed.stringOrNull("str"))
        assertEquals(42L, parsed.longOrNull("num"))
        assertEquals(0.5, parsed.doubleOrNull("dec"))
        assertEquals(true, parsed.boolOrNull("flag"))
        assertEquals(JsonValue.Null, parsed["nil"])
        assertEquals(3, parsed.arrayOrNull("arr")?.items?.size)

        val reParsed = JsonParser.parse(parsed.toJsonString())
        assertEquals(parsed, reParsed)

        assertNull(JsonParser.parseOrNull("{bad json"))
        assertNull(JsonParser.parseOrNull("{\"a\":1} trailing"))
        assertNull(JsonParser.parseOrNull(""))
    }

    @Test
    fun emailNormalizationAndValidation() {
        val invalid = listOf("", "   ", "not-an-email", "a@b", "a@@b.example.com", "a b@example.com", "a@b..example.com", "a@-b.example.com")
        for (email in invalid) {
            assertNull(Bydel.normalizeEmail(email), "Expected invalid: $email")
        }
        assertEquals("user@example.com", Bydel.normalizeEmail("  User@Example.COM "))
    }

    @Test
    fun uuidV4FormatIsValid() {
        val regex = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        repeat(10) {
            val id = DefaultRandom.generateUuidV4()
            assertTrue(regex.matches(id), "Invalid UUID v4: $id")
        }
    }

    @Test
    fun backoffAndJitterFollowSpec() {
        val client = Bydel(
            BydelConfig(
                projectUrl = "https://news.example.com",
                platform = "android",
                storage = MemoryStorage(),
                clock = { 0L },
                rng = { 0.5 },
                uuid = { "11111111-1111-4111-8111-111111111111" },
            ),
        )
        assertEquals(60_000L, client.computeBackoffMs(1, null))
        assertEquals(120_000L, client.computeBackoffMs(2, null))
        assertEquals(240_000L, client.computeBackoffMs(3, null))
        assertEquals(15_360_000L, client.computeBackoffMs(9, null))
        assertEquals(180_000L, client.computeBackoffMs(1, 180))
        assertEquals(480_000L, client.computeBackoffMs(4, 180))
        assertEquals(86_400_000L, client.computeBackoffMs(9, 604_800))

        val low = Bydel(BydelConfig(projectUrl = "https://news.example.com", rng = { 0.0 }))
        val high = Bydel(BydelConfig(projectUrl = "https://news.example.com", rng = { 0.999999 }))
        assertEquals(48_000L, low.computeBackoffMs(1, null))
        assertEquals(72_000L, high.computeBackoffMs(1, null))
    }

    @Test
    fun queueCapDropsOldestEventAndPreservesSubscribe() {
        val clock = AtomicLong(Time.parseIso("2026-06-01T12:00:00.000Z")!!)
        val storage = MemoryStorage()
        val offlineHttp = BydelHttpClient { throw BydelHttpException("offline") }
        val items = (1..49).map { i ->
            mapOf(
                "id" to JsonValue.Str("q-pre-$i"),
                "kind" to JsonValue.Str("event"),
                "payload" to jsonObjectOf(
                    "install_id" to JsonValue.Str("11111111-1111-4111-8111-111111111111"),
                    "event" to JsonValue.Str("custom_$i"),
                ),
                "attempts" to JsonValue.Num.of(0),
                "next_retry_at" to JsonValue.Str("2026-06-01T12:00:00.000Z"),
                "created_at" to JsonValue.Str("2026-06-01T12:00:00.000Z"),
            )
        }
        val initial = jsonObjectOf(
            "schema_version" to JsonValue.Num.of(1),
            "install_id" to JsonValue.Str("11111111-1111-4111-8111-111111111111"),
            "state" to JsonValue.Str("not_asked"),
            "first_seen_at" to JsonValue.Str("2026-06-01T00:00:00.000Z"),
            "queue" to JsonValue.Arr(items.map { JsonValue.Obj(it) }),
        )
        storage.set(initial.toJsonString())

        val client = Bydel(
            BydelConfig(
                projectUrl = "https://news.example.com",
                platform = "android",
                storage = storage,
                http = offlineHttp,
                clock = { clock.get() },
                rng = { 0.5 },
            ),
        )
        // Subscribe adds a subscribe item -> 50 total
        assertEquals(SubscribeResult.Queued, client.prompt.subscribe(SubscribeParams("user@example.com")))
        // Adding an event drops the oldest event (custom_1), never the subscribe
        client.settingsOpened()

        val saved = JsonParser.parseObjectOrNull(storage.snapshot())!!
        val queue = saved.arrayOrNull("queue")!!.items.map { it as JsonValue.Obj }
        assertEquals(50, queue.size)
        assertTrue(queue.any { it.stringOrNull("kind") == "subscribe" })
        assertFalse(queue.any { it.objectOrNull("payload")?.stringOrNull("event") == "custom_1" })
        assertTrue(queue.any { it.objectOrNull("payload")?.stringOrNull("event") == "settings_opened" })
    }

    @Test
    fun fileStoragePersistsAtomically() {
        val tempDir = Files.createTempDirectory("bydel-kotlin-test").toFile()
        try {
            val target = File(tempDir, "nested/bydel.json")
            val storage = FileStorage(target)
            assertNull(storage.get())

            val client = Bydel.builder()
                .projectUrl("https://news.example.com")
                .platform("android")
                .storage(storage)
                .clock { 1_780_315_200_000L }
                .uuid { "99999999-9999-4999-8999-999999999999" }
                .build()

            client.prompt.later()
            val reloaded = FileStorage(target).get()
            assertNotNull(reloaded)
            val parsed = JsonParser.parseObjectOrNull(reloaded)!!
            assertEquals("later", parsed.stringOrNull("state"))
            assertEquals("99999999-9999-4999-8999-999999999999", parsed.stringOrNull("install_id"))
        } finally {
            tempDir.deleteRecursively()
        }
    }
}
