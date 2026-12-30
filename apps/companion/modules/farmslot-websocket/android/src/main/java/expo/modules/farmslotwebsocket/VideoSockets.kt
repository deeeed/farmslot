package expo.modules.farmslotwebsocket

import java.util.concurrent.ConcurrentHashMap
import okio.ByteString

/** Takes the binary messages of one socket, so they never enter JavaScript. */
interface SocketBinarySink {
  /** Called in order on the socket's reader thread. Must hand off and return. */
  fun receive(message: ByteString)

  fun ended()
}

internal interface SinkHost {
  /** A sink that comes after the end is told so at once. */
  fun attach(sink: SocketBinarySink)
}

/** Where a native consumer finds the socket JavaScript opened. */
object VideoSockets {
  private val sockets = ConcurrentHashMap<Int, SinkHost>()

  /** `sourceId` is the one `openVideoSocket` returned. */
  fun attach(sink: SocketBinarySink, sourceId: Int) {
    sockets[sourceId]?.attach(sink) ?: sink.ended()
  }

  internal fun add(id: Int, socket: SinkHost) {
    sockets[id] = socket
  }

  /** A reloaded app counts its ids from the start again, so an old socket may not remove a new one. */
  internal fun remove(id: Int, socket: SinkHost) {
    sockets.remove(id, socket)
  }
}
