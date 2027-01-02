package dev.e2e.android;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;

/**
 * One reply at a time, in a buffer that the next one uses again, so a session that takes many screenshots does not leave
 * the heap a few megabytes of garbage for each. `src/android/protocol.rs` reads what this writes.
 */
final class Writer {
  private static final int NULL = 0xffff, NEW = 0xfffe, MOST_STRINGS = 0xfff0;

  private final Frame bytes = new Frame();
  private final HashMap<String, Integer> strings = new HashMap<>();
  final DataOutputStream out = new DataOutputStream(bytes);

  /** Drops what was written and begins a reply. */
  Writer begin() {
    strings.clear();
    bytes.begin();
    return this;
  }

  void send(OutputStream to, int id, int status, boolean delivered) throws IOException {
    bytes.send(to, id, status, delivered);
  }

  /** A string that was already sent is its two-byte index. */
  Writer text(CharSequence value) throws IOException {
    if (value == null) {
      out.writeShort(NULL);
      return this;
    }
    String key = value.toString();
    Integer index = strings.get(key);
    if (index != null) {
      out.writeShort(index);
      return this;
    }
    if (strings.size() < MOST_STRINGS) strings.put(key, strings.size());
    byte[] utf8 = key.getBytes(StandardCharsets.UTF_8);
    out.writeShort(NEW);
    out.writeInt(utf8.length);
    out.write(utf8);
    return this;
  }

  Writer flag(boolean value) throws IOException {
    out.writeByte(value ? 1 : 0);
    return this;
  }

  Writer number(int value) throws IOException {
    out.writeInt(value);
    return this;
  }

  Writer rect(android.graphics.Rect rect) throws IOException {
    return number(rect.left).number(rect.top).number(rect.right).number(rect.bottom);
  }

  /** Keeps room for the head in front of the answer, so that both go out in one write and neither is copied for it. */
  private static final class Frame extends ByteArrayOutputStream {
    private static final int HEAD = 10;

    Frame() {
      super(1 << 15);
    }

    void begin() {
      count = HEAD;
    }

    void send(OutputStream to, int id, int status, boolean delivered) throws IOException {
      ByteBuffer.wrap(buf).putInt(count - 4).putInt(id).put((byte) status).put((byte) (delivered ? 1 : 0));
      to.write(buf, 0, count);
    }
  }
}
