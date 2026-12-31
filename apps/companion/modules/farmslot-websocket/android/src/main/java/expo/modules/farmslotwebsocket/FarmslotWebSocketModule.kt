package expo.modules.farmslotwebsocket

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString

/**
 * OkHttp offers permessage-deflate (RFC 7692) on every WebSocket. React Native's own module keeps
 * OkHttp's 1 KB floor, so small frames go out uncompressed; this one compresses every frame.
 */
class FarmslotWebSocketModule : Module() {
  private val sockets = ConcurrentHashMap<Int, Connection>()

  private val client by lazy {
    OkHttpClient.Builder()
      .connectTimeout(30, TimeUnit.SECONDS)
      .writeTimeout(30, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .minWebSocketMessageToCompress(0L)
      // A redirect could move a wss:// sign-in to cleartext ws:// (see withNoWebSocketRedirects.cjs).
      .followRedirects(false)
      .followSslRedirects(false)
      .build()
  }

  override fun definition() = ModuleDefinition {
    Name("FarmslotWebSocket")

    Events(EVENT_OPEN, EVENT_MESSAGE, EVENT_CLOSE)

    Constant("binarySinks") { true }

    Constant("deviceKey") { true }

    AsyncFunction("deviceKeyPublic") { DeviceKey.publicKey() }

    AsyncFunction("deviceKeySign") { text: String -> DeviceKey.sign(text) }

    Function("sha256") { text: String -> DeviceKey.sha256(text) }

    Function("randomId") { DeviceKey.randomId() }

    Function("connect") { id: Int, url: String ->
      val request = Request.Builder().url(url).build()
      val connection = Connection(id)
      sockets[id] = connection
      VideoSockets.add(id, connection)
      connection.socket = client.newWebSocket(request, connection)
    }

    Function("send") { id: Int, text: String ->
      sockets[id]?.send(text) ?: false
    }

    Function("close") { id: Int, code: Int, reason: String ->
      sockets[id]?.close(code, reason)
    }

    OnDestroy {
      for (connection in sockets.values) connection.close(GOING_AWAY, "")
    }
  }

  private inner class Connection(private val id: Int) : WebSocketListener(), SinkHost {
    /** Set by `connect`; callbacks can run first, so they use their own argument. */
    lateinit var socket: WebSocket
    private var closed = false
    private var sink: SocketBinarySink? = null

    @Synchronized
    override fun attach(sink: SocketBinarySink) {
      if (closed) sink.ended() else this.sink = sink
    }

    /** False when the frame will never leave: OkHttp's queue is full, or the socket is closing. */
    fun send(text: String): Boolean {
      if (socket.send(text)) return true
      finish(ABNORMAL_CLOSURE, "", "WebSocket send queue is closed")
      socket.cancel()
      return false
    }

    fun close(code: Int, reason: String) {
      if (!socket.close(code, reason)) socket.cancel()
      finish(code, reason, "")
    }

    override fun onOpen(webSocket: WebSocket, response: Response) {
      emit(EVENT_OPEN, "extensions" to (response.header("Sec-WebSocket-Extensions") ?: ""))
    }

    override fun onMessage(webSocket: WebSocket, text: String) {
      emit(EVENT_MESSAGE, "data" to text)
    }

    /** Only a video socket has a sink; a binary frame carries nothing for any other. */
    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
      synchronized(this) { sink }?.receive(bytes)
    }

    /** The peer's close frame, with its exact code: 1008 tells the client its access ended. */
    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
      // Answers the handshake. A peer's code can be one this side may not send, such as 1005.
      webSocket.close(NORMAL_CLOSURE, null)
      finish(code, reason, "")
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
      finish(ABNORMAL_CLOSURE, "", t.message ?: t.javaClass.simpleName)
    }

    @Synchronized
    private fun emit(event: String, field: Pair<String, Any>) {
      if (!closed) sendEvent(event, mapOf("id" to id, field))
    }

    /** Nothing follows the one close event. */
    @Synchronized
    private fun finish(code: Int, reason: String, error: String) {
      if (closed) return
      closed = true
      sockets.remove(id)
      VideoSockets.remove(id, this)
      sink?.ended()
      sink = null
      sendEvent(
        EVENT_CLOSE,
        mapOf(
          "id" to id,
          "code" to code,
          "reason" to reason,
          "error" to error,
          "blocked" to false,
        ),
      )
    }
  }

  companion object {
    private const val EVENT_OPEN = "onOpen"
    private const val EVENT_MESSAGE = "onMessage"
    private const val EVENT_CLOSE = "onClose"
    private const val NORMAL_CLOSURE = 1000
    private const val GOING_AWAY = 1001
    private const val ABNORMAL_CLOSURE = 1006
  }
}
