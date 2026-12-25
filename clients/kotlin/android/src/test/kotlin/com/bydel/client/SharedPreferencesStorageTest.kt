package com.bydel.client

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class SharedPreferencesStorageTest {

    private class FakePreferences : SharedPreferences {
        val values = HashMap<String, String?>()

        override fun getString(key: String?, defValue: String?): String? = values[key] ?: defValue
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val changes = HashMap<String, String?>()
            override fun putString(key: String?, value: String?) = apply { changes[key!!] = value }
            override fun apply() = values.putAll(changes)
            override fun commit(): Boolean = error("not used")
            override fun putStringSet(key: String?, values: MutableSet<String>?) = error("not used")
            override fun putInt(key: String?, value: Int) = error("not used")
            override fun putLong(key: String?, value: Long) = error("not used")
            override fun putFloat(key: String?, value: Float) = error("not used")
            override fun putBoolean(key: String?, value: Boolean) = error("not used")
            override fun remove(key: String?) = error("not used")
            override fun clear() = error("not used")
        }

        override fun getAll(): MutableMap<String, *> = error("not used")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?) = error("not used")
        override fun getInt(key: String?, defValue: Int) = error("not used")
        override fun getLong(key: String?, defValue: Long) = error("not used")
        override fun getFloat(key: String?, defValue: Float) = error("not used")
        override fun getBoolean(key: String?, defValue: Boolean) = error("not used")
        override fun contains(key: String?) = error("not used")
        override fun registerOnSharedPreferenceChangeListener(
            listener: SharedPreferences.OnSharedPreferenceChangeListener?,
        ) = error("not used")
        override fun unregisterOnSharedPreferenceChangeListener(
            listener: SharedPreferences.OnSharedPreferenceChangeListener?,
        ) = error("not used")
    }

    private class FakeContext : ContextWrapper(null) {
        val files = HashMap<Pair<String?, Int>, FakePreferences>()
        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences =
            files.getOrPut(name to mode) { FakePreferences() }
    }

    @Test
    fun `state of version 0_1_0 is found after an app update and then holds the token`() {
        val context = FakeContext()
        // File, key and format as 0.1.0 wrote them. README names the file for the backup rules.
        val prefs = FakePreferences()
        context.files["bydel" to Context.MODE_PRIVATE] = prefs
        prefs.values["bydel_state"] =
            """{"schema_version":1,"install_id":"11111111-1111-4111-8111-111111111111","state":"subscribed",""" +
            """"first_seen_at":"2026-06-01T00:00:00.000Z","ask_count":1,"queue":[]}"""

        val client = Bydel(
            BydelConfig(
                projectUrl = "https://news.example.com",
                storage = SharedPreferencesStorage(context),
                http = {
                    BydelHttpResponse(200, bodyText = """{"ok":true,"next":"check_email","signup_token":"tok-1"}""")
                },
            ),
        )
        assertEquals("11111111-1111-4111-8111-111111111111", client.installId())
        assertEquals(PromptState.SUBSCRIBED, client.state())

        client.prompt.subscribe("user@example.com")
        assertEquals(true, prefs.values["bydel_state"]?.contains(""""signup_token":"tok-1""""))
        assertEquals(setOf<Pair<String?, Int>>("bydel" to Context.MODE_PRIVATE), context.files.keys)
    }

    @Test
    fun `nothing stored reads as null`() {
        assertNull(SharedPreferencesStorage(FakeContext()).get())
    }
}
