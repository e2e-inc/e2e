package dev.e2e.android;

import android.app.UiAutomation;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.hardware.SyncFence;
import android.hardware.display.DisplayManager;
import android.media.Image;
import android.media.ImageReader;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.view.Surface;
import android.view.accessibility.AccessibilityEvent;
import java.io.IOException;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.function.Consumer;

/** The pixels of the default display: captures of it, and whether it holds still. */
final class Screen {
  private static final int MIRROR_WIDTH = 270, MIRROR_HEIGHT = 600;
  /** The columns along each side that a scroll bar takes, which fades for a while after a list came to rest. */
  private static final int SCROLL_BAR = 3;
  /** One pixel in this many is compared, along each side of the mirror. */
  private static final int STEP = 2;
  /** The limits of `src/settle.rs`: a caret or a spinner stays under them, and anything that moves passes them. */
  private static final int CELL_CHANGE = 12;
  private static final double STILL_SHARE = 0.005, STILL_MEAN = 2;
  /** A screen that changed no more than a spinner and scrolled nothing for this long is still, although frames keep coming. */
  private static final long SPINNER_MS = 1000;
  /**
   * Apps go on drawing frames that look the same after a move is over, some 260 ms after a launch. They say that a move is on
   * only while it shows nothing yet. Within a move the longest time that nothing visible changes is some 50 ms, but for a list
   * that a busy app has no rows for yet: it scrolls through blank space, and only its scroll events tell.
   */
  private static final long UNSEEN_MS = 200;
  private static final long POLL_MS = 32;

  private final UiAutomation ui;
  private final Object lock = new Object();
  private final Png encoder = new Png();
  private ImageReader reader;
  private Frames framesReader;
  private Object mirror;
  private boolean mirrorMissing;
  private int frames;
  private long changedAt;
  private long movedAt;
  private long stirredAt = SystemClock.uptimeMillis();
  /** When a frame last differed from the one before it, as `differs` tells. */
  private long seenAt;
  /** When a view last said that it scrolled, which it does every 100 ms while it does. */
  private long scrolledAt;
  private byte[] picture = new byte[0], before = new byte[0];
  /** The rows of the mirror that the status bar takes. Its icons fade for a while after an app comes up. */
  private volatile int barRows;
  private byte[] still;
  private Capture capture;
  private boolean captureMissing;
  final Toasts toasts = new Toasts();

  Screen(UiAutomation ui) {
    this.ui = ui;
    ui.setOnAccessibilityEventListener(event -> {
      if (event.getEventType() == AccessibilityEvent.TYPE_VIEW_SCROLLED) scrolled(event.getEventTime());
      else if (event.getEventType() == AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED) toasts.announced(event);
    });
  }

  private void scrolled(long at) {
    synchronized (lock) {
      scrolledAt = Math.max(scrolledAt, at);
      lock.notifyAll();
    }
  }

  /** Input went out, so what the screen shows is about to change. */
  void stirred() {
    stirredAt = SystemClock.uptimeMillis();
  }

  /** Takes note of the status bar of a display that fills the mirror. In any other the bar is left to count as content. */
  void statusBar(int width, int height, int bar) {
    double scale = Math.min((double) MIRROR_WIDTH / width, (double) MIRROR_HEIGHT / height);
    double above = (MIRROR_HEIGHT - height * scale) / 2;
    barRows = height > width && above < MIRROR_HEIGHT / 20.0 ? (int) Math.ceil(above + bar * scale) : 0;
  }

  /** How long nothing had been drawn at `then`, 0 when something was since, or -1 when nothing watches. */
  int quietBefore(long then) {
    if (reader == null) return -1;
    synchronized (lock) {
      return (int) Math.max(0, Math.min(Integer.MAX_VALUE, then - Math.max(changedAt, stirredAt)));
    }
  }

  /** How long the picture had been the same and nothing had scrolled at `then`, or -1 when it did not change since the last input. */
  int unseenBefore(long then) {
    synchronized (lock) {
      return seenAt > stirredAt ? (int) Math.max(0, Math.min(Integer.MAX_VALUE, then - Math.max(seenAt, scrolledAt))) : -1;
    }
  }

  /**
   * Waits up to `limit` for a screen that held still for `quiet`. `idle` is how long ago the driver last changed something
   * by a way this server does not see. `anew` is whether this is the first of the requests that make up one wait.
   */
  void settle(Writer reply, int quiet, int limit, int idle, boolean anew) throws Exception {
    long started = SystemClock.uptimeMillis();
    long deadline = started + limit;
    long floor = Math.max(stirredAt, started - idle);
    boolean mirrored = watch();
    boolean settled;
    int first;
    int count;
    synchronized (lock) {
      // Nothing looked at the screen between two waits, so the last one says nothing of what moves now.
      if (!mirrored && anew) {
        still = null;
        changedAt = movedAt = started;
      }
      first = frames;
    }
    while (true) {
      long wait;
      synchronized (lock) {
        long now = SystemClock.uptimeMillis();
        long untilQuiet = Math.max(changedAt, floor) + quiet - now;
        long untilSpinner = Math.max(Math.max(movedAt, scrolledAt), floor) + Math.max(quiet, SPINNER_MS) - now;
        long left = Math.min(untilQuiet, untilSpinner);
        if (seenAt > floor) left = Math.min(left, Math.max(seenAt, scrolledAt) + Math.max(quiet, UNSEEN_MS) - now);
        settled = left <= 0;
        if (settled || now >= deadline) {
          count = frames - first;
          break;
        }
        wait = Math.max(1, Math.min(left, deadline - now));
        if (mirrored) {
          lock.wait(wait);
          continue;
        }
      }
      SystemClock.sleep(Math.min(wait, POLL_MS));
      Bitmap full = ui.takeScreenshot();
      if (full != null) {
        byte[] next = cells(full);
        synchronized (lock) {
          compare(next);
        }
      }
    }
    reply.flag(settled).number(count);
  }

  /** Starts to watch the screen. False when this Android cannot mirror it, so captures have to be compared instead. */
  boolean watch() {
    if (reader != null) return true;
    if (mirrorMissing) return false;
    synchronized (lock) {
      changedAt = movedAt = SystemClock.uptimeMillis();
    }
    HandlerThread thread = new HandlerThread("e2e-frames");
    ImageReader opened = null;
    try {
      // Android 14 and later. The compositor then sends a frame when something was drawn, and nothing else.
      Method create = DisplayManager.class.getMethod("createVirtualDisplay", String.class, int.class, int.class, int.class, Surface.class);
      thread.start();
      opened = ImageReader.newInstance(MIRROR_WIDTH, MIRROR_HEIGHT, PixelFormat.RGBA_8888, 3);
      if (Build.VERSION.SDK_INT >= 33 && ("ranchu".equals(Build.HARDWARE) || "goldfish".equals(Build.HARDWARE))) {
        try {
          framesReader = new Frames();
        } catch (ReflectiveOperationException ignored) {
          framesReader = null;
        }
      }
      opened.setOnImageAvailableListener(this::frame, new Handler(thread.getLooper()));
      mirror = create.invoke(null, "e2e-mirror", MIRROR_WIDTH, MIRROR_HEIGHT, 0, opened.getSurface());
      if (mirror == null) throw new IOException("no virtual display");
      reader = opened;
      return true;
    } catch (ReflectiveOperationException | IOException | RuntimeException missing) {
      if (opened != null) opened.close();
      thread.quit();
      mirrorMissing = true;
      return false;
    }
  }

  private void frame(ImageReader source) {
    byte[][] cellsBox = new byte[1][];
    boolean[] seenBox = new boolean[1];
    try (Image image = source.acquireLatestImage()) {
      if (image == null) return;
      Consumer<Image.Plane> scan = plane -> {
        cellsBox[0] = cells(plane.getBuffer(), plane.getRowStride(), MIRROR_WIDTH, MIRROR_HEIGHT);
        seenBox[0] = differs(plane.getBuffer(), plane.getRowStride());
      };
      if (framesReader != null) {
        try {
          framesReader.read(image, scan);
        } catch (ReflectiveOperationException | IOException | RuntimeException ignored) {
          framesReader = null;
          scan.accept(image.getPlanes()[0]);
        }
      } else {
        scan.accept(image.getPlanes()[0]);
      }
    }
    byte[] cells = cellsBox[0];
    if (cells == null) return;
    boolean seen = seenBox[0];
    synchronized (lock) {
      compare(cells);
      changedAt = SystemClock.uptimeMillis();
      if (seen) seenAt = changedAt;
      lock.notifyAll();
    }
  }

  /** Locks a frame without a fence: the emulator's Gralloc5 mapper (`mapper.ranchu.so`) never closes the one `Image.getPlanes()` hands it. */
  private static final class Frames {
    private final Method wrap, destroy, lock, unlock;

    Frames() throws ReflectiveOperationException {
      Class<?> graphic = Class.forName("android.graphics.GraphicBuffer");
      wrap = graphic.getMethod("createFromHardwareBuffer", HardwareBuffer.class);
      destroy = graphic.getMethod("destroy");
      lock = ImageReader.class.getMethod("initializeImagePlanes", int.class, graphic, int.class, int.class,
          long.class, int.class, int.class, Rect.class);
      unlock = ImageReader.class.getMethod("unlockGraphicBuffer", graphic);
    }

    void read(Image image, Consumer<Image.Plane> use) throws ReflectiveOperationException, IOException {
      try (SyncFence drawn = image.getFence()) {
        drawn.awaitForever();
      }
      try (HardwareBuffer hardware = image.getHardwareBuffer()) {
        Object graphic = wrap.invoke(null, hardware);
        try {
          Rect all = new Rect(0, 0, image.getWidth(), image.getHeight());
          Image.Plane[] planes =
              (Image.Plane[]) lock.invoke(null, 1, graphic, -1, PixelFormat.RGBA_8888, 0L, 0, 0, all);
          try {
            use.accept(planes[0]);
          } finally {
            unlock.invoke(null, graphic);
          }
        } finally {
          destroy.invoke(graphic);
        }
      }
    }
  }

  /** Whether any pixel changed since the last frame, but for the status bar and the scroll bars. */
  private boolean differs(ByteBuffer pixels, int stride) {
    byte[] last = picture;
    picture = before.length == stride * MIRROR_HEIGHT ? before : new byte[stride * MIRROR_HEIGHT];
    before = last;
    pixels.position(0);
    pixels.get(picture, 0, Math.min(picture.length, pixels.remaining()));
    if (last.length != picture.length) return true;
    for (int y = barRows; y < MIRROR_HEIGHT; y++) {
      int at = y * stride + SCROLL_BAR * 4, end = y * stride + (MIRROR_WIDTH - SCROLL_BAR) * 4;
      if (!Arrays.equals(picture, at, end, last, at, end)) return true;
    }
    return false;
  }

  /** Compares with the first frame of the still stretch, not the last one, so a slow fade counts as motion too. */
  private void compare(byte[] cells) {
    frames++;
    int changed = 0;
    long total = 0;
    if (still != null && still.length == cells.length) {
      for (int i = 0; i < cells.length; i++) {
        int change = Math.abs((cells[i] & 255) - (still[i] & 255));
        if (change > CELL_CHANGE) changed++;
        total += change;
      }
      if (changed <= cells.length * STILL_SHARE && total <= cells.length * STILL_MEAN) return;
    }
    still = cells;
    changedAt = movedAt = SystemClock.uptimeMillis();
  }

  private static byte[] cells(Bitmap full) throws Refusal {
    Bitmap soft = null;
    Bitmap small = null;
    try {
      soft = full.copy(Bitmap.Config.ARGB_8888, false);
      if (soft == null) throw new Refusal(Refusal.FAILED, "Android could not read the screenshot");
      small = Bitmap.createScaledBitmap(soft, MIRROR_WIDTH, MIRROR_HEIGHT, true);
      ByteBuffer buffer = ByteBuffer.allocate(small.getByteCount());
      small.copyPixelsToBuffer(buffer);
      return cells(buffer, small.getRowBytes(), MIRROR_WIDTH, MIRROR_HEIGHT);
    } finally {
      if (small != null && small != soft) small.recycle();
      if (soft != null) soft.recycle();
      full.recycle();
    }
  }

  private static byte[] cells(ByteBuffer pixels, int stride, int width, int height) {
    byte[] cells = new byte[(width / STEP) * (height / STEP)];
    byte[] row = new byte[width * 4];
    int next = 0;
    for (int y = 0; y + STEP <= height; y += STEP) {
      pixels.position(y * stride);
      pixels.get(row);
      for (int at = 0; at + STEP * 4 <= row.length; at += STEP * 4) {
        cells[next++] = (byte) (((row[at] & 255) * 77 + (row[at + 1] & 255) * 150 + (row[at + 2] & 255) * 29) >> 8);
      }
    }
    return cells;
  }

  /** The encoded picture, and then its width and height, so that the driver can cut them off and keep the picture in place. */
  void shot(Writer reply, boolean png, int quality) throws Exception {
    Bitmap bitmap = capture();
    try {
      boolean written = png && encoder.write(bitmap, reply.out);
      if (!written && !bitmap.compress(png ? Bitmap.CompressFormat.PNG : Bitmap.CompressFormat.JPEG, quality, reply.begin().out)) {
        throw new Refusal(Refusal.FAILED, "Android could not encode the screenshot");
      }
      reply.number(bitmap.getWidth()).number(bitmap.getHeight());
    } finally {
      // Its pixels are not on the heap, so they give the collector no reason to run.
      bitmap.recycle();
    }
  }

  private Bitmap capture() throws Exception {
    if (!captureMissing && Build.VERSION.SDK_INT >= 34) {
      try {
        if (capture == null) capture = new Capture();
        return capture.picture();
      } catch (ReflectiveOperationException | RuntimeException missing) {
        captureMissing = true;
      }
    }
    Bitmap full = ui.takeScreenshot();
    if (full == null) throw new Refusal(Refusal.FAILED, "Android returned no screenshot");
    return full;
  }

  /** `IWindowManager.captureDisplay`, which the public call wraps in work that doubles its time. */
  private static final class Capture {
    private final Object manager;
    private final Class<?> builder;
    private final Method captureDisplay, createListener, getBuffer;

    Capture() throws ReflectiveOperationException {
      manager = windowManager();
      String name = "android.window.ScreenCapture";
      Class<?> type;
      try {
        // The later builds of Android 16 renamed it.
        type = Class.forName(name + "Internal");
        name += "Internal";
      } catch (ClassNotFoundException older) {
        type = Class.forName(name);
      }
      builder = Class.forName(name + "$CaptureArgs$Builder");
      createListener = type.getMethod("createSyncCaptureListener");
      getBuffer = Class.forName(name + "$SynchronousScreenCaptureListener").getMethod("getBuffer");
      getBuffer.setAccessible(true);
      Method found = null;
      for (Method method : Class.forName("android.view.IWindowManager").getMethods()) {
        if (method.getName().equals("captureDisplay")) found = method;
      }
      if (found == null) throw new NoSuchMethodException("captureDisplay");
      captureDisplay = found;
    }

    Bitmap picture() throws ReflectiveOperationException {
      Object buffer = take();
      // The bitmap holds on to the pixels by itself.
      try (HardwareBuffer pixels = pixels(buffer)) {
        Bitmap bitmap = (Bitmap) buffer.getClass().getMethod("asBitmap").invoke(buffer);
        if (bitmap == null) throw new InvocationTargetException(null, "captureDisplay returned no picture");
        return bitmap;
      }
    }

    private static HardwareBuffer pixels(Object buffer) throws ReflectiveOperationException {
      return (HardwareBuffer) buffer.getClass().getMethod("getHardwareBuffer").invoke(buffer);
    }

    /** A `ScreenshotHardwareBuffer`. */
    private Object take() throws ReflectiveOperationException {
      Object arguments = builder.getConstructor().newInstance();
      builder.getMethod("setFrameScale", float.class).invoke(arguments, 1f);
      Object listener = createListener.invoke(null);
      captureDisplay.invoke(manager, 0, builder.getMethod("build").invoke(arguments), listener);
      Object buffer = getBuffer.invoke(listener);
      if (buffer == null) throw new InvocationTargetException(null, "captureDisplay returned nothing");
      return buffer;
    }
  }

  /**
   * The window manager, asked of the service manager itself. `WindowManagerGlobal` hands out the same one, but from Android 17
   * on its first look also reads the animator scale from `ApplicationSharedMemory`, which only a process that was started as
   * an app is handed: under `app_process` that look throws, once.
   */
  static Object windowManager() throws ReflectiveOperationException {
    Object binder = Class.forName("android.os.ServiceManager").getMethod("getService", String.class).invoke(null, "window");
    return Class.forName("android.view.IWindowManager$Stub").getMethod("asInterface", IBinder.class).invoke(null, binder);
  }
}
