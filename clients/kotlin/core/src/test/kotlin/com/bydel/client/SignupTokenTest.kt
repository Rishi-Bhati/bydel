package com.bydel.client

import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermission
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SignupTokenTest {

    /** Answers each path with what the test put there; a path without an answer is offline. */
    private class FakeServer : BydelHttpClient {
        val replies = HashMap<String, Pair<Int, String>>()
        val requests = ArrayList<Pair<String, JsonValue.Obj?>>()
        var before: (path: String) -> Unit = {}

        override fun execute(request: BydelHttpRequest): BydelHttpResponse {
            val path = request.url.removePrefix(PROJECT_URL)
            synchronized(requests) { requests.add(path to JsonParser.parseObjectOrNull(request.body)) }
            before(path)
            val (status, body) = replies[path] ?: throw BydelHttpException("offline")
            return BydelHttpResponse(status = status, bodyText = body)
        }

        fun accept(token: String?, next: String = "check_email") {
            val field = if (token == null) "" else ""","signup_token":"$token""""
            replies["/v1/subscribe"] = 200 to """{"ok":true,"next":"$next"$field}"""
        }

        fun status(state: String) {
            replies["/v1/status"] = 200 to """{"ok":true,"state":"$state","channel":null}"""
        }

        fun bodies(path: String) = requests.filter { it.first == path }.map { it.second!! }
    }

    private val server = FakeServer()
    private val storage = MemoryStorage()

    private fun client(store: BydelStorage = storage) = Bydel(
        BydelConfig(
            projectUrl = PROJECT_URL,
            platform = "android",
            storage = store,
            http = server,
            clock = { NOW },
            rng = { 0.5 },
            uuid = { INSTALL_ID },
        ),
    )

    private fun saved() = JsonParser.parseObjectOrNull(storage.snapshot())!!

    private fun stored(state: String, extra: String = "") =
        """{"schema_version":1,"install_id":"$INSTALL_ID","state":"$state",""" +
            """"first_seen_at":"2026-06-01T00:00:00.000Z",$extra"queue":[]}"""

    @Test
    fun `token of the last sign-up goes out with the next one, also after a restart`() {
        server.accept("tok-1")
        client().prompt.subscribe("user@example.com")
        server.accept("tok-2")
        client().prompt.subscribe("user@example.com")
        assertEquals("tok-2", saved().stringOrNull("signup_token"))

        // A reply without a token (older server) ends the stored one.
        server.accept(null)
        client().prompt.subscribe("user@example.com")
        assertEquals(JsonValue.Null, saved()["signup_token"])
        client().prompt.subscribe("user@example.com")

        val bodies = server.bodies("/v1/subscribe")
        assertEquals(listOf(null, "tok-1", "tok-2", null), bodies.map { it.stringOrNull("signup_token") })
        assertFalse(bodies.first().fields.containsKey("signup_token"))
        assertFalse(bodies.last().fields.containsKey("signup_token"))
    }

    @Test
    fun `queued sign-up gets the token when it is sent and saves the new one at once`() {
        server.accept("tok-1", next = "done")
        val client = client()
        client.prompt.subscribe("user@example.com")
        server.replies.remove("/v1/subscribe")
        assertEquals(SubscribeResult.Queued, client.prompt.subscribe("user@example.com"))

        val queued = saved().arrayOrNull("queue")!!.items.map { it as JsonValue.Obj }
            .single { it.stringOrNull("kind") == "subscribe" }
        assertFalse(queued.objectOrNull("payload")!!.fields.containsKey("signup_token"))
        assertEquals("tok-1", saved().stringOrNull("signup_token"))

        server.accept("tok-2")
        var savedBeforeRefresh: String? = null
        server.before = { path ->
            if (path == "/v1/config") savedBeforeRefresh = saved().stringOrNull("signup_token")
        }
        client.syncForce()
        assertEquals("tok-1", server.bodies("/v1/subscribe").last().stringOrNull("signup_token"))
        assertEquals("tok-2", savedBeforeRefresh)
        assertEquals("tok-2", saved().stringOrNull("signup_token"))
    }

    @Test
    fun `refused sign-up keeps the token`() {
        server.accept("tok-1")
        val client = client()
        client.prompt.subscribe("user@example.com")
        server.replies["/v1/subscribe"] = 403 to """{"ok":false,"error":"signup_closed"}"""
        client.prompt.subscribe("user@example.com")
        assertEquals("tok-1", saved().stringOrNull("signup_token"))
    }

    @Test
    fun `status forgets the token only when its sign-up ended or was replaced`() {
        val cases = listOf(
            Triple("unsubscribed", false, null),
            Triple("not_asked", false, null),
            Triple("not_asked", true, null),
            Triple("pending", true, null),
            Triple("subscribed", true, null),
            Triple("pending", false, "tok-1"),
            Triple("subscribed", false, "tok-1"),
        )
        for ((state, challenge, expected) in cases) {
            storage.set(stored("pending", """"signup_token":"tok-1","challenge_pending":$challenge,"""))
            server.status(state)
            client().syncForce()
            assertEquals(expected, saved().stringOrNull("signup_token"), "$state, challenge_pending=$challenge")
        }
    }

    @Test
    fun `sign-up waits for a status request, so a late reply cannot undo it`() {
        storage.set(stored("subscribed", """"signup_token":"tok-1","""))
        server.status("unsubscribed")
        server.accept("tok-2")
        val statusSent = CountDownLatch(1)
        val release = CountDownLatch(1)
        server.before = { path ->
            if (path == "/v1/status") {
                statusSent.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
        }
        val client = client()
        val sync = thread { client.syncForce() }
        assertTrue(statusSent.await(5, TimeUnit.SECONDS))
        val subscribe = thread { client.prompt.subscribe("user@example.com") }
        // Wait until the sign-up is stopped at the lock; it must not have reached the server.
        val deadline = System.currentTimeMillis() + 5_000
        while (subscribe.state != Thread.State.BLOCKED && System.currentTimeMillis() < deadline) Thread.sleep(5)
        assertEquals(Thread.State.BLOCKED, subscribe.state)
        assertTrue(synchronized(server.requests) { server.bodies("/v1/subscribe") }.isEmpty())
        release.countDown()
        sync.join(5_000)
        subscribe.join(5_000)

        assertEquals(PromptState.PENDING, client.state())
        assertEquals("tok-2", saved().stringOrNull("signup_token"))
    }

    @Test
    fun `storage of an older version loads without losing anything`() {
        val old = """{"schema_version":1,"install_id":"$INSTALL_ID","state":"subscribed",""" +
            """"pre_subscribe_state":null,"challenge_pending":false,"channel":"beta",""" +
            """"first_seen_at":"2026-06-01T00:00:00.000Z","ask_count":2,""" +
            """"last_asked_at":"2026-06-02T00:00:00.000Z","deferred_at":"2026-06-03T00:00:00.000Z",""" +
            """"last_sync_at":"2026-06-04T00:00:00.000Z","config_etag":"\"v1\"","config":null,""" +
            """"queue":[{"id":"q-1","kind":"event","payload":{"event":"settings_opened"},"attempts":1,""" +
            """"next_retry_at":"2026-06-05T00:00:00.000Z","created_at":"2026-06-04T00:00:00.000Z"}]}"""
        storage.set(old)
        val client = client()
        assertEquals(PromptState.SUBSCRIBED, client.state())
        assertEquals(old, storage.snapshot(), "loading must not rewrite valid storage")

        client.settingsOpened()
        val before = JsonParser.parseObjectOrNull(old)!!.fields
        assertEquals(before + ("signup_token" to JsonValue.Null), saved().fields)
    }

    @Test
    fun `token of the wrong type is ignored`() {
        storage.set(stored("subscribed", """"signup_token":42,"""))
        server.accept(null)
        client().prompt.subscribe("user@example.com")
        assertFalse(server.bodies("/v1/subscribe").single().fields.containsKey("signup_token"))
    }

    @Test
    fun `token never shows in results, events or printed requests`() {
        server.accept("tok-secret")
        val client = client()
        val shown = StringBuilder()
        shown.append(client.prompt.subscribe("user@example.com"))
        client.settingsOpened()
        server.replies["/v1/events"] = 200 to """{"ok":true}"""
        shown.append(client.syncForce())
        shown.append(server.bodies("/v1/events").single().toJsonString())
        shown.append(BydelHttpRequest(HttpMethod.POST, PROJECT_URL, body = """{"signup_token":"tok-secret"}"""))
        shown.append(BydelHttpResponse(200, bodyText = """{"signup_token":"tok-secret"}"""))
        assertFalse(shown.contains("tok-secret"), shown.toString())
    }

    @Test
    fun `queued sign-up survives a reply that is not from Bydel`() {
        client().prompt.subscribe("user@example.com")
        for (reply in listOf(200 to "<title>Sign in to this network</title>", 302 to "", 201 to "{}")) {
            server.replies["/v1/subscribe"] = reply
            assertEquals(1, client().syncForce().remaining, reply.toString())
        }
        server.accept("tok-1")
        assertEquals(1, client().syncForce().flushed)
        assertEquals("tok-1", saved().stringOrNull("signup_token"))

        // A clear no from Bydel still ends it.
        server.replies.remove("/v1/subscribe")
        client().prompt.subscribe("user@example.com")
        server.replies["/v1/subscribe"] = 200 to """{"ok":false,"error":"invalid_email"}"""
        assertEquals(0, client().syncForce().remaining)
    }

    @Test
    fun `a full disk does not turn an accepted sign-up into an error`() {
        var full = false
        val client = client(object : BydelStorage {
            override fun get(): String? = storage.get()
            override fun set(value: String) = if (full) throw java.io.IOException("No space left") else storage.set(value)
        })
        full = true
        server.accept("tok-1")
        assertEquals(SubscribeResult.Success(SubscribeNext.CHECK_EMAIL), client.prompt.subscribe("user@example.com"))
        full = false
        server.accept("tok-2")
        client.prompt.subscribe("user@example.com")
        assertEquals("tok-1", server.bodies("/v1/subscribe").last().stringOrNull("signup_token"))
        assertEquals("tok-2", saved().stringOrNull("signup_token"))
    }

    @Test
    fun `a sign-up is not redirected to another host`() {
        val server = com.sun.net.httpserver.HttpServer.create(java.net.InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange ->
            exchange.requestBody.readBytes()
            exchange.responseHeaders.add("Location", "http://127.0.0.1:1/login")
            exchange.sendResponseHeaders(302, -1)
            exchange.close()
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}/v1/subscribe"
            assertEquals(302, HttpUrlConnectionClient().execute(BydelHttpRequest(HttpMethod.POST, url, body = "{}")).status)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `state file is readable by its owner only`() {
        val dir = Files.createTempDirectory("bydel-kotlin-test").toFile()
        try {
            val file = File(dir, "bydel.json")
            // As an older version left it.
            file.writeText(stored("subscribed"))
            file.setReadable(true, false)
            FileStorage(file).set(stored("subscribed", """"signup_token":"tok-1","""))
            val fileStore = Files.getFileStore(file.toPath())
            if (!fileStore.supportsFileAttributeView("posix")) return
            assertEquals(
                setOf(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE),
                Files.getPosixFilePermissions(file.toPath()),
            )
        } finally {
            dir.deleteRecursively()
        }
    }

    private companion object {
        const val PROJECT_URL = "https://news.example.com"
        const val INSTALL_ID = "11111111-1111-4111-8111-111111111111"
        const val NOW = 1_780_315_200_000L
    }
}
