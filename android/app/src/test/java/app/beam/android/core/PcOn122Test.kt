package app.beam.android.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** (Android 1.22; server 1.42.1) A PC that's on while its Beam app isn't: the line, as the web's devices.js `offlineWhy`. */
class PcOn122Test {
    private val now = 1_800_000_000_000L

    private fun device(json: String) = Device.parse(JSONObject(json))

    @Test
    fun theServersOwnPc() {
        // Nobody signed in since it started: at once.
        val fresh = device("""{"id":"d","name":"Desktop","platform":"windows","online":false,"lastSeen":${now - 5_000},"host":true,"pcOn":{"since":${now - 60_000},"signedIn":false}}""")
        assertEquals("On, nobody signed in", fresh.pcOnLine(now))
        assertEquals("On, nobody signed in", Format.presence(fresh, now))
        // Someone has: only after a minute (an app restarting).
        val signed = device("""{"id":"d","name":"Desktop","platform":"windows","online":false,"lastSeen":${now - 30_000},"host":true,"pcOn":{"signedIn":true}}""")
        assertNull(signed.pcOnLine(now))
        assertEquals("On, Beam not running", signed.pcOnLine(now + 31_000))
        // Unknown (Windows' records unreadable) counts as "someone may have".
        val unknown = device("""{"id":"d","name":"Desktop","platform":"windows","online":false,"lastSeen":${now - 90_000},"host":true,"pcOn":{"signedIn":null}}""")
        assertEquals("On, Beam not running", unknown.pcOnLine(now))
        // Online: nothing to say.
        val online = device("""{"id":"d","name":"Desktop","platform":"windows","online":true,"lastSeen":$now,"host":true,"pcOn":{"signedIn":false}}""")
        assertNull(online.pcOnLine(now))
        assertEquals("Online", Format.presence(online, now))
    }

    @Test
    fun aWindowsPcTailscaleStillSees() {
        val pc = device("""{"id":"l","name":"Laptop","platform":"windows","online":false,"lastSeen":${now - 3 * 60_000},"tailscale":{"dns":"laptop.example.ts.net","online":true}}""")
        assertNull(pc.pcOnLine(now)) // under 4 minutes: Tailscale may not have noticed yet
        assertEquals("PC on, Beam not running", pc.pcOnLine(now + 60_000))
        assertEquals("laptop.example.ts.net", pc.tailscaleDns)
        // Off Tailscale, its sign-in run out, a phone, a browser: none of them "on".
        val off = device("""{"id":"l","name":"Laptop","platform":"windows","online":false,"lastSeen":${now - 600_000},"tailscale":{"online":false}}""")
        assertNull(off.pcOnLine(now))
        val expired = device("""{"id":"l","name":"Laptop","platform":"windows","online":false,"lastSeen":${now - 600_000},"tailscale":{"online":true,"expired":true}}""")
        assertNull(expired.pcOnLine(now))
        val phone = device("""{"id":"p","name":"Phone","platform":"android","online":false,"lastSeen":${now - 600_000},"tailscale":{"online":true}}""")
        assertNull(phone.pcOnLine(now))
        val web = device("""{"id":"w","name":"Edge","platform":"web","online":false,"lastSeen":${now - 600_000},"host":true,"pcOn":{"signedIn":false}}""")
        assertNull(web.pcOnLine(now))
    }

    @Test
    fun theCacheKeepsIt() {
        val d = device("""{"id":"d","name":"Desktop","platform":"windows","online":false,"lastSeen":${now - 5_000},"host":true,"pcOn":{"since":${now - 60_000},"signedIn":false},"tailscale":{"online":true}}""")
        val back = Device.parse(d.toJson())
        assertEquals(d.host, back.host)
        assertEquals(d.pcOn, back.pcOn)
        assertEquals(d.tailscaleOnline, back.tailscaleOnline)
        assertEquals("On, nobody signed in", back.pcOnLine(now))
    }

    @Test
    fun theConversationListCarriesIt() {
        val d = device("""{"id":"d","name":"Desktop","platform":"windows","online":false,"lastSeen":${System.currentTimeMillis() - 5_000},"host":true,"pcOn":{"signedIn":false}}""")
        val s = Conversations.summaries("me", listOf(d), emptyList(), emptyMap(), notes = false).first { it.key == "d" }
        assertEquals("On, nobody signed in", s.pcOn)
    }
}
