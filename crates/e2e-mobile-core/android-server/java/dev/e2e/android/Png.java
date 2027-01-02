package dev.e2e.android;

import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.hardware.HardwareBuffer;
import android.os.Build;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.zip.CRC32;
import java.util.zip.Deflater;

/**
 * Writes the PNG of a screen in a fraction of the time `Bitmap.compress` takes, which compresses hard and ignores the
 * quality it is given. It goes through the picture a few rows at a time in buffers that the next picture uses again.
 */
final class Png {
  /** The lowest level that kept the files of real screens no larger than those of `Bitmap.compress`. Level 1 is faster, but made them 13 to 27% larger. */
  private static final int LEVEL = 4;
  private static final int ROWS = 16;
  private static final int TYPE = 4, MOST_DATA = 1 << 16;
  private static final int IHDR = 0x49484452, SRGB = 0x73524742, IDAT = 0x49444154, IEND = 0x49454e44;
  private static final byte DEPTH = 8, RGB = 2, FILTER_UP = 2;
  private static final int OPAQUE = 0xff000000;

  private final Deflater deflater = new Deflater(LEVEL);
  private final CRC32 crc = new CRC32();
  /** The type of a chunk and its data, which is what its checksum covers. */
  private final byte[] chunk = new byte[TYPE + MOST_DATA];
  /** The row above, and then the rows at hand. */
  private int[] pixels = new int[0];
  private byte[] filtered = new byte[0];

  /** False when the picture is not an opaque one of eight bits in sRGB. What `out` was given by then is of no use. */
  boolean write(Bitmap bitmap, DataOutputStream out) throws IOException {
    if (!isPlain(bitmap)) return false;
    Bitmap soft = bitmap.getConfig() == Bitmap.Config.HARDWARE ? bitmap.copy(Bitmap.Config.ARGB_8888, false) : bitmap;
    if (soft == null) return false;
    try {
      return encode(soft, out);
    } finally {
      if (soft != bitmap) soft.recycle();
    }
  }

  /** Whether its pixels can be read as eight bits of sRGB each without a change to any. */
  private static boolean isPlain(Bitmap bitmap) {
    if (!ColorSpace.get(ColorSpace.Named.SRGB).equals(bitmap.getColorSpace())) return false;
    if (bitmap.getConfig() != Bitmap.Config.HARDWARE) return bitmap.getConfig() == Bitmap.Config.ARGB_8888;
    // An older Android does not say how deep the colors of a hardware bitmap are.
    if (Build.VERSION.SDK_INT < 31) return false;
    try (HardwareBuffer buffer = bitmap.getHardwareBuffer()) {
      return buffer.getFormat() == HardwareBuffer.RGBA_8888;
    }
  }

  private boolean encode(Bitmap bitmap, DataOutputStream out) throws IOException {
    int width = bitmap.getWidth(), height = bitmap.getHeight();
    int stride = 1 + width * 3;
    if (pixels.length != width * (ROWS + 1)) {
      pixels = new int[width * (ROWS + 1)];
      filtered = new byte[stride * ROWS];
    }
    Arrays.fill(pixels, 0, width, 0);
    out.writeLong(0x89504e470d0a1a0aL);
    data().putInt(width).putInt(height).put(DEPTH).put(RGB).put((byte) 0).put((byte) 0).put((byte) 0);
    send(out, IHDR, 13);
    data().put((byte) 0);
    send(out, SRGB, 1);

    deflater.reset();
    int size = 0;
    for (int y = 0; y < height; y += ROWS) {
      int rows = Math.min(ROWS, height - y);
      bitmap.getPixels(pixels, width, width, 0, y, width, rows);
      int shared = OPAQUE;
      for (int row = 0; row < rows; row++) shared &= filter(pixels, (row + 1) * width, width, filtered, row * stride);
      if (shared != OPAQUE) return false;
      System.arraycopy(pixels, rows * width, pixels, 0, width);
      deflater.setInput(filtered, 0, rows * stride);
      boolean last = y + rows == height;
      if (last) deflater.finish();
      while (last ? !deflater.finished() : !deflater.needsInput()) {
        size += deflater.deflate(chunk, TYPE + size, MOST_DATA - size);
        if (size < MOST_DATA) continue;
        send(out, IDAT, size);
        size = 0;
      }
    }
    if (size > 0) send(out, IDAT, size);
    send(out, IEND, 0);
    return true;
  }

  /** Writes what a row differs by from the one above it, and returns the bits of alpha that all its pixels share. */
  private static int filter(int[] pixels, int from, int width, byte[] to, int at) {
    int shared = OPAQUE;
    to[at++] = FILTER_UP;
    for (int i = from, end = from + width; i < end; i++) {
      int pixel = pixels[i], above = pixels[i - width];
      shared &= pixel;
      to[at] = (byte) ((pixel >> 16) - (above >> 16));
      to[at + 1] = (byte) ((pixel >> 8) - (above >> 8));
      to[at + 2] = (byte) (pixel - above);
      at += 3;
    }
    return shared;
  }

  private ByteBuffer data() {
    return ByteBuffer.wrap(chunk, TYPE, MOST_DATA);
  }

  private void send(DataOutputStream out, int type, int size) throws IOException {
    ByteBuffer.wrap(chunk).putInt(type);
    crc.reset();
    crc.update(chunk, 0, TYPE + size);
    out.writeInt(size);
    out.write(chunk, 0, TYPE + size);
    out.writeInt((int) crc.getValue());
  }
}
