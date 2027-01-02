package dev.e2e.android;

import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.InputType;
import android.text.TextUtils;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.util.HashSet;
import java.util.Objects;
import java.util.Set;

/** Touches, keys, and text. */
final class Input {
  private static final int ASYNC = 0, WAIT_FOR_FINISH = 2;
  /** What keys may go to besides whatever has the focus: the app of the field that is filled, or that field alone. */
  private static final int FILLED_APP = 1, HANDED_FIELD = 2;
  /** One move per frame of a 120 Hz screen. */
  private static final int MOVE_MS = 8;
  /**
   * A finger makes its way in this many moves at least, and takes longer when this process was held up. A list only takes the
   * touch over at the first one, so one that jumps to the end scrolls nothing.
   */
  private static final int LEAST_MOVES = 4;
  /** A field restarts its input connection when its text is replaced, and loses keys that arrive before that is done. */
  private static final long AFTER_EDIT_MS = 50;
  private static final long PASTE_MS = 500;
  /** Chrome and a web view say there what a node is on its page. No other view has it. */
  private static final String WEB_ROLE = "AccessibilityNodeInfo.chromeRole";
  /** How many fields in a row make a code, and by how many pixels their sizes differ where a layout rounds them. */
  private static final int LEAST_BOXES = 3, ROUNDED = 2;
  /** How long an app may take to move the focus on from a field that is full. */
  private static final long MOVES_ON_MS = 500;
  private static final long REFUSES_MS = 1000;
  /** Holds when the last finger went down. It outlives this process, and like that time it is gone once the device restarts. */
  private static final String FINGER = "debug.e2e.finger";

  private final UiAutomation ui;
  private final Screen screen;
  private final Nodes nodes;
  Device clipboard;
  /** What the driver sends. While it waits for an answer, that is only the word that it gave up on it. */
  InputStream driver;
  /** Input went out during the current request. */
  boolean sent;
  private long editedAt = -AFTER_EDIT_MS;
  private Object manager;
  private Method inject;
  private boolean direct = true;
  private boolean remembers;
  /** The one field a secret may go into: the one the last secret fill gave the focus, or found it in. */
  private AccessibilityNodeInfo handed;
  /** The field that the last fill gave the focus, or found it in. */
  private AccessibilityNodeInfo filled;

  Input(UiAutomation ui, Screen screen, Nodes nodes) {
    this.ui = ui;
    this.screen = screen;
    this.nodes = nodes;
  }

  /**
   * A server that ended in the middle of a gesture left its finger on the screen, and Android refuses every touch until that
   * is gone. React Native lets go only of a finger that went down at the time it is told, and until then it takes a tap
   * elsewhere for a part of the old touch. Without a finger on the screen Android drops this, and no app hears of it.
   */
  void liftLeftover() {
    long now = SystemClock.uptimeMillis();
    long down = now;
    try {
      long saved = Long.parseLong(Device.property(FINGER));
      if (saved > 0 && saved <= now) down = saved;
    } catch (ReflectiveOperationException | RuntimeException unknown) {
      // Android itself takes any time.
    }
    letGo(down, 0, 0);
    sent = false;
    remembers = true;
  }

  /** Leaves the time for the next server. An instrumentation may not, and is not asked again. */
  private void remember(long down) {
    if (!remembers) return;
    try {
      Device.setProperty(FINGER, String.valueOf(down));
    } catch (ReflectiveOperationException | RuntimeException refused) {
      remembers = false;
    }
  }

  /**
   * No tap goes out once the driver gave up, which it may have before the first, and none after the first once `limit`
   * milliseconds are over: another screen may be up by then.
   */
  void touch(float x, float y, int count, int interval, int hold, int limit) throws Exception {
    long deadline = SystemClock.uptimeMillis() + limit;
    for (int i = 0; i < count; i++) {
      if (i > 0) SystemClock.sleep(interval);
      boolean isLate = i > 0 && SystemClock.uptimeMillis() >= deadline;
      if (isLate || driver.available() > 0) throw new Refusal(Refusal.FAILED, "stopped after " + i + " of " + count + " taps");
      long down = SystemClock.uptimeMillis();
      remember(down);
      try {
        finger(down, MotionEvent.ACTION_DOWN, x, y);
        stay(hold);
        finger(down, MotionEvent.ACTION_UP, x, y);
      } catch (Exception failed) {
        letGo(down, x, y);
        throw failed;
      }
    }
  }

  /** Keeps a finger where it is, for as long as the driver waits for that. */
  private void stay(int time) throws Exception {
    long end = SystemClock.uptimeMillis() + time;
    for (long left = time; left > 0; left = end - SystemClock.uptimeMillis()) {
      SystemClock.sleep(Math.min(MOVE_MS, left));
      requireWanted();
    }
  }

  private void requireWanted() throws Exception {
    if (driver.available() > 0) throw new Refusal(Refusal.FAILED, "stopped in the middle of the gesture");
  }

  /**
   * Takes a finger off the screen whose gesture failed or is not wanted anymore. An app takes that for no tap and no drop. One
   * that was busy gets it after the touch it did not answer.
   */
  private void letGo(long down, float x, float y) {
    try {
      point(down, MotionEvent.ACTION_CANCEL, x, y, InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_FINGER, ASYNC);
    } catch (Exception gone) {
      // The gesture's own failure says more.
    }
  }

  /**
   * Holds, moves in step with the clock as far as `LEAST_MOVES` lets it, rests, and lifts. A finger that slows down leaves a
   * list where it was dragged. One that carries something goes `past` the end by that many pixels and comes back to it: a
   * list gives a row the place of another only once the row has gone past that one.
   */
  void drag(float x1, float y1, float x2, float y2, int hold, int duration, int rest, boolean slows, float past) throws Exception {
    requireWanted();
    long down = SystemClock.uptimeMillis();
    remember(down);
    try {
      move(down, x1, y1, x2, y2, hold, duration, rest, slows, past);
    } catch (Exception failed) {
      letGo(down, x2, y2);
      throw failed;
    }
  }

  private void move(long down, float x1, float y1, float x2, float y2, int hold, int duration, int rest, boolean slows, float past)
      throws Exception {
    finger(down, MotionEvent.ACTION_DOWN, x1, y1);
    stay(hold);
    long start = SystemClock.uptimeMillis(), gone = 0, most = Math.max(MOVE_MS, duration / LEAST_MOVES);
    for (long next = MOVE_MS; next < duration; next += MOVE_MS) {
      long early = start + next - SystemClock.uptimeMillis();
      if (early > 0) SystemClock.sleep(early);
      requireWanted();
      start = Math.max(start, SystemClock.uptimeMillis() - gone - most);
      gone = SystemClock.uptimeMillis() - start;
      float share = Math.min(1f, (float) gone / duration);
      // The end goes out once, below. A finger seen there twice has slowed down, and so does the list it flings.
      if (share == 1f) break;
      float way = slows ? slowed(share) : share;
      finger(down, MotionEvent.ACTION_MOVE, x1 + (x2 - x1) * way, y1 + (y2 - y1) * way);
    }
    long early = start + duration - SystemClock.uptimeMillis();
    if (early > 0) SystemClock.sleep(early);
    requireWanted();
    finger(down, MotionEvent.ACTION_MOVE, x2, y2);
    float length = (float) Math.hypot(x2 - x1, y2 - y1);
    if (past > 0 && length > 0) {
      SystemClock.sleep(MOVE_MS);
      requireWanted();
      finger(down, MotionEvent.ACTION_MOVE, x2 + (x2 - x1) * past / length, y2 + (y2 - y1) * past / length);
      SystemClock.sleep(MOVE_MS);
      requireWanted();
      finger(down, MotionEvent.ACTION_MOVE, x2, y2);
    }
    // An app guesses where a finger goes on to, until the finger is seen to rest.
    for (long lift = SystemClock.uptimeMillis() + rest; SystemClock.uptimeMillis() < lift; ) {
      SystemClock.sleep(Math.min(MOVE_MS, rest));
      requireWanted();
      finger(down, MotionEvent.ACTION_MOVE, x2, y2);
    }
    requireWanted();
    finger(down, MotionEvent.ACTION_UP, x2, y2);
  }

  /** How far along a finger is that keeps one speed for the first half of the time and then slows down to a stop. */
  private static float slowed(float share) {
    float left = 1 - share;
    return share <= 0.5f ? share * 4 / 3 : 1 - left * left * 4 / 3;
  }

  void hover(float x, float y) throws Exception {
    long now = SystemClock.uptimeMillis();
    // Android tells each window itself that the pointer entered or left it, and refuses a second enter.
    point(now, MotionEvent.ACTION_HOVER_MOVE, x, y, InputDevice.SOURCE_MOUSE, MotionEvent.TOOL_TYPE_MOUSE, WAIT_FOR_FINISH);
  }

  private void finger(long down, int action, float x, float y) throws Exception {
    int mode = action == MotionEvent.ACTION_MOVE ? ASYNC : WAIT_FOR_FINISH;
    point(down, action, x, y, InputDevice.SOURCE_TOUCHSCREEN, MotionEvent.TOOL_TYPE_FINGER, mode);
  }

  private void point(long down, int action, float x, float y, int source, int tool, int mode) throws Exception {
    MotionEvent.PointerProperties pointer = new MotionEvent.PointerProperties();
    pointer.id = 0;
    pointer.toolType = tool;
    MotionEvent.PointerCoords at = new MotionEvent.PointerCoords();
    at.x = x;
    at.y = y;
    at.pressure = action == MotionEvent.ACTION_UP ? 0 : 1;
    at.size = 1;
    // React Native knows a touch by when its first event happened, and looks for that time in the cancel's down time.
    long now = action == MotionEvent.ACTION_DOWN ? down : SystemClock.uptimeMillis();
    MotionEvent event = MotionEvent.obtain(
        down, now, action, 1, new MotionEvent.PointerProperties[] {pointer}, new MotionEvent.PointerCoords[] {at},
        0, 0, 1, 1, 0, 0, source, 0);
    try {
      send(event, mode, "touch");
    } finally {
      event.recycle();
    }
  }

  void key(int code, int meta, int goal) throws Exception {
    afterEdit();
    if (goal == FILLED_APP) requireFilledApp();
    long down = SystemClock.uptimeMillis();
    for (int action : new int[] {KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP}) {
      KeyEvent event = new KeyEvent(
          down, SystemClock.uptimeMillis(), action, code, 0, meta, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, KeyEvent.FLAG_FROM_SYSTEM, InputDevice.SOURCE_KEYBOARD);
      sendKey(event, WAIT_FOR_FINISH);
    }
  }

  /**
   * A secret's keys each wait for the one before, since any of them can make the app move the focus on. So do the keys for a
   * field that holds only so many characters: a code may have one for each digit, and the app moves the focus on once one is
   * full. In a row of such boxes each key waits for the focus to go on, also where no box says how much it holds.
   *
   * A keyboard for Japanese, Korean, or Chinese makes words of its own out of keys, so a text for one is not for keys either.
   */
  void type(int goal, String text) throws Exception {
    KeyCharacterMap keys = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
    KeyEvent[][] typed = new KeyEvent[text.length()][];
    for (int i = 0; i < typed.length; i++) {
      typed[i] = keys.getEvents(new char[] {text.charAt(i)});
      if (typed[i] == null) throw new Refusal(Refusal.UNSPELLABLE, "the text has characters that no key types");
    }
    afterEdit();
    boolean sensitive = goal == HANDED_FIELD;
    AccessibilityNodeInfo active = goal == FILLED_APP ? requireFilledApp() : sensitive ? null : field();
    Rect box = sensitive || typed.length < 2 ? null : codeBox(active);
    boolean isForKeys = sensitive || box != null || takesNoWords(active) || text.matches("[\\n\\t]*");
    if (!isForKeys && clipboard.composes()) throw new Refusal(Refusal.UNSPELLABLE, "the keyboard would make other words of the text");
    boolean fills = box == null && !sensitive && mayFill(active, text);
    boolean advanced = false;
    AccessibilityNodeInfo last = box != null && isFull(active) ? null : active;
    for (int i = 0; i < typed.length; i++) {
      if (fills && (i > 0 || isFull(active))) fills = hasRoom();
      // Enter and Tab need no room.
      if (box != null && (i > 0 || last == null) && !isBreak(text.charAt(i))) {
        AccessibilityNodeInfo next = afterBox(last, box);
        boolean isStuck = next == null || next.equals(last) || isFull(next);
        advanced |= last != null && next != null && !next.equals(last) && !isBreak(text.charAt(i - 1));
        if (isStuck && advanced && next != null && isBox(next, box) && holds(next, 1)) {
          throw new Refusal(Refusal.FAILED, "the boxes took " + i + " of " + typed.length + " characters, and the focus stays in a full one");
        }
        // The app took the focus away, or never moves it on by itself: these are no boxes of a code.
        if (isStuck && (next == null || !advanced)) box = null;
        last = next;
      }
      boolean waits = sensitive || fills || box != null || i == typed.length - 1;
      press(typed[i], sensitive, waits);
    }
  }

  private static boolean isBreak(char typed) {
    return typed == '\n' || typed == '\t';
  }

  /**
   * The place of a field that is one of the boxes of a code, or null. Such a box says that it holds one character, or it is
   * a small one in a row of its like: Compose and web pages do not say how much a field holds.
   */
  private Rect codeBox(AccessibilityNodeInfo field) throws Exception {
    if (field == null) return null;
    Rect box = bounds(field);
    if (isLimited(field)) return field.getMaxTextLength() == 1 ? box : null;
    if (box.isEmpty() || box.width() > 2 * box.height()) return null;
    int row = 0;
    for (AccessibilityNodeInfo other : nodes.fields()) if (isBox(other, box) && Math.abs(bounds(other).top - box.top) <= ROUNDED) row++;
    return row >= LEAST_BOXES ? box : null;
  }

  /** Whether a field holds one character like the `box` of a code: it says so, or says nothing and is as large. */
  private static boolean isBox(AccessibilityNodeInfo field, Rect box) {
    if (isLimited(field)) return field.getMaxTextLength() == 1;
    Rect bounds = bounds(field);
    return Math.abs(bounds.width() - box.width()) <= ROUNDED && Math.abs(bounds.height() - box.height()) <= ROUNDED;
  }

  /**
   * Waits for the focus to leave the box that got the `last` key, and answers with the field that has it then. An app that
   * draws late shows that box empty for a moment, so only the focus tells. It is null for none.
   */
  private AccessibilityNodeInfo afterBox(AccessibilityNodeInfo last, Rect box) throws Exception {
    long deadline = SystemClock.uptimeMillis() + MOVES_ON_MS;
    while (true) {
      AccessibilityNodeInfo now = field();
      boolean waits = now == null || isFull(now) || now.equals(last) && isBox(now, box);
      if (!waits || SystemClock.uptimeMillis() >= deadline) return now;
      SystemClock.sleep(MOVE_MS);
    }
  }

  /** Whether a field is for digits or a password, which no keyboard makes words of. */
  private static boolean takesNoWords(AccessibilityNodeInfo field) {
    if (field == null) return false;
    int kind = field.getInputType() & InputType.TYPE_MASK_CLASS;
    return field.isPassword() || kind == InputType.TYPE_CLASS_NUMBER || kind == InputType.TYPE_CLASS_PHONE || kind == InputType.TYPE_CLASS_DATETIME;
  }

  /** The key of one character, with the Shift it needs. Only the last event waits, unless each has to. */
  private void press(KeyEvent[] events, boolean sensitive, boolean waits) throws Exception {
    Set<Integer> held = new HashSet<>();
    int next = 0;
    try {
      for (; next < events.length; next++) {
        KeyEvent event = events[next];
        boolean press = event.getAction() == KeyEvent.ACTION_DOWN;
        if (sensitive && press) requireHanded(field());
        if (!press) held.remove(event.getKeyCode());
        sendKey(KeyEvent.changeTimeRepeat(event, SystemClock.uptimeMillis(), 0), sensitive || waits && next == events.length - 1 ? WAIT_FOR_FINISH : ASYNC);
        if (press) held.add(event.getKeyCode());
      }
    } finally {
      // A Shift whose character did not go out would stay down.
      for (; next < events.length && !held.isEmpty(); next++) {
        boolean lifts = events[next].getAction() == KeyEvent.ACTION_UP && held.remove(events[next].getKeyCode());
        if (lifts) inject(KeyEvent.changeTimeRepeat(events[next], SystemClock.uptimeMillis(), 0), ASYNC);
      }
    }
  }

  /** Whether a field says how many characters it holds at most. */
  private static boolean isLimited(AccessibilityNodeInfo field) {
    return field != null && field.getMaxTextLength() > 0;
  }

  /** Whether typing `text` may fill the field or move focus, leaving room for apps that add formatting characters. */
  private static boolean mayFill(AccessibilityNodeInfo field, String text) {
    if (!isLimited(field)) return false;
    if (isFull(field) || text.indexOf('\n') >= 0 || text.indexOf('\t') >= 0) return true;
    CharSequence current = field.isShowingHintText() ? null : field.getText();
    int length = current == null ? 0 : current.length();
    return length + text.length() * 2L >= field.getMaxTextLength();
  }

  /** Whether a field holds all the characters it can, with none of them selected for the next key to replace. */
  private static boolean isFull(AccessibilityNodeInfo field) {
    return isLimited(field) && holds(field, field.getMaxTextLength());
  }

  private static boolean holds(AccessibilityNodeInfo field, int length) {
    CharSequence text = field.getText();
    boolean holds = text != null && !field.isShowingHintText() && text.length() >= length;
    return holds && field.getTextSelectionStart() == field.getTextSelectionEnd();
  }

  /**
   * Waits while the field with the focus is full, and answers whether the next key has somewhere to go. A full field drops
   * the key, and the app moves the focus to the next one in its own time, as a person who types sees. One that stays full is
   * no part of a code, so the keys after it wait no longer.
   */
  private boolean hasRoom() throws Exception {
    long deadline = SystemClock.uptimeMillis() + MOVES_ON_MS;
    while (true) {
      AccessibilityNodeInfo field = field();
      if (field == null || !isFull(field)) return true;
      if (SystemClock.uptimeMillis() >= deadline) return false;
      SystemClock.sleep(MOVE_MS);
    }
  }

  /** Sends a key, and releases one whose press failed, which would repeat for as long as it stays down. */
  private void sendKey(KeyEvent event, int mode) throws Exception {
    try {
      send(event, mode, "key");
    } catch (Exception failed) {
      if (event.getAction() == KeyEvent.ACTION_DOWN) inject(KeyEvent.changeAction(event, KeyEvent.ACTION_UP), ASYNC);
      throw failed;
    }
  }

  private void send(InputEvent event, int mode, String what) throws Exception {
    boolean taken;
    try {
      taken = inject(event, mode);
    } finally {
      screen.stirred();
    }
    // An app that is busy for longer than Android waits has the event all the same, and handles it later.
    if (taken || mode == WAIT_FOR_FINISH) sent = true;
    if (!taken) throw new Refusal(Refusal.FAILED, mode == WAIT_FOR_FINISH ? "the app did not take the " + what + " in time" : "Android refused the " + what);
  }

  /** UiAutomation's own injection waits for two frames around each event, so it is only the way out when the direct one is gone. */
  private boolean inject(InputEvent event, int mode) {
    if (direct) {
      try {
        if (inject == null) {
          Class<?> type = Class.forName("android.hardware.input." + (Build.VERSION.SDK_INT >= 34 ? "InputManagerGlobal" : "InputManager"));
          manager = type.getMethod("getInstance").invoke(null);
          inject = type.getMethod("injectInputEvent", InputEvent.class, int.class);
        }
        return (Boolean) inject.invoke(manager, event, mode);
      } catch (ReflectiveOperationException | RuntimeException missing) {
        direct = false;
      }
    }
    return ui.injectInputEvent(event, mode == WAIT_FOR_FINISH);
  }

  private void afterEdit() {
    long left = editedAt + AFTER_EDIT_MS - SystemClock.uptimeMillis();
    if (left > 0) SystemClock.sleep(left);
  }

  /**
   * Taps the point unless the field there has the focus already, and returns once a field has it. For a secret that is the
   * field at the point and no other, and it is remembered. `aimed` is the app that the point was found in, and empty when
   * that is not known. A field of another app that came to the front has nothing to do with the tap, but a search bar that is
   * no field itself may open the search of another app. `view` is the view of a field on a screen that never stops drawing,
   * or 0. Such a field may have left the point by the time the fields were read, so it is known by its view and tapped where
   * it is then: `right` and `down` pixels from the center of its box, which is how far from the center the point was found.
   * Something may be over the center, and a tap there would go to that. Another field may be at the point by then, or get
   * there before the tap lands, and it was not asked for: so nothing is tapped once that view is gone, and no field but that
   * view gets the text, secret or not. Answers with the view of the field that has the focus.
   */
  int focus(float x, float y, int timeout, boolean sensitive, int view, float right, float down, String aimed) throws Exception {
    handed = null;
    AccessibilityNodeInfo before = field();
    if (before != null && isAt(before, x, y, view)) {
      requireOf(aimed, before);
      return hand(before, sensitive);
    }
    AccessibilityNodeInfo wanted = null;
    for (AccessibilityNodeInfo field : nodes.fields()) if (field.isVisibleToUser() && isAt(field, x, y, view)) wanted = field;
    if (wanted != null) requireOf(aimed, wanted);
    else if (!aimed.isEmpty() && !isUp(aimed)) throw elsewhere();
    boolean mayOpenApp = wanted == null && !sensitive && view == 0;
    CharSequence app = aimed;
    if (aimed.isEmpty() && !mayOpenApp) {
      AccessibilityNodeInfo tapped = wanted == null ? ui.getRootInActiveWindow() : wanted;
      app = tapped == null ? null : tapped.getPackageName();
    }
    if (view != 0) {
      if (wanted == null || !wanted.refresh()) throw new Refusal(Refusal.NO_FIELD, "the field is gone from the screen");
      Rect now = new Rect();
      wanted.getBoundsInScreen(now);
      x = now.exactCenterX() + right;
      y = now.exactCenterY() + down;
    }
    touch(x, y, 1, 0, 0, timeout);
    long deadline = SystemClock.uptimeMillis() + timeout;
    while (true) {
      AccessibilityNodeInfo now = field();
      boolean isOfApp = now != null && (mayOpenApp || app == null || TextUtils.equals(app, now.getPackageName()));
      boolean isTaken = isOfApp && (view != 0 ? now.hashCode() == view : covers(now, x, y) || now.equals(wanted) || !sensitive && !now.equals(before) && !isThere(wanted));
      if (isTaken) return hand(now, sensitive);
      if (SystemClock.uptimeMillis() >= deadline) throw new Refusal(Refusal.NO_FIELD, "a tap there gave no text field the focus");
      SystemClock.sleep(MOVE_MS);
    }
  }

  /** Takes the field that has the focus as it is, without a tap, if it is the one that was read as `view` and is at the point. */
  void bind(int view, float x, float y, boolean sensitive) throws Exception {
    handed = null;
    AccessibilityNodeInfo field = field();
    if (field == null || field.hashCode() != view || !covers(field, x, y)) throw new Refusal(Refusal.NO_FIELD, "the focus is not in that field");
    hand(field, sensitive);
  }

  private int hand(AccessibilityNodeInfo field, boolean sensitive) {
    handed = sensitive ? field : null;
    filled = field;
    return field.hashCode();
  }

  private static void requireOf(String aimed, AccessibilityNodeInfo field) throws Refusal {
    if (!aimed.isEmpty() && !TextUtils.equals(aimed, field.getPackageName())) throw elsewhere();
  }

  private static Refusal elsewhere() {
    return new Refusal(Refusal.NO_FIELD, "another app came to the front");
  }

  /** Refuses keys for a fill once another app is in front. An app may take the focus away as soon as it has enough. */
  private AccessibilityNodeInfo requireFilledApp() throws Exception {
    AccessibilityNodeInfo focused = field();
    AccessibilityNodeInfo front = focused != null ? focused : ui.getRootInActiveWindow();
    if (front != null && !isOfFilledApp(front)) throw elsewhere();
    return focused;
  }

  private boolean isOfFilledApp(AccessibilityNodeInfo node) {
    return filled != null && TextUtils.equals(filled.getPackageName(), node.getPackageName());
  }

  /** Whether an app has a window on the screen. */
  private boolean isUp(String app) throws Exception {
    for (AccessibilityNodeInfo root : nodes.roots(nodes.windows())) if (root != null && TextUtils.equals(app, root.getPackageName())) return true;
    return false;
  }

  /**
   * Whether the field that was tapped is still up. As long as it is, a focus somewhere else is not its own: a web view that a
   * tap brings the focus back to has it in the field that had it last, also when the page ignores the tap.
   */
  private static boolean isThere(AccessibilityNodeInfo field) {
    return field != null && field.refresh() && field.isVisibleToUser();
  }

  /** Refuses a secret unless the field that has the focus is the one it was handed for. */
  private void requireHanded(AccessibilityNodeInfo field) throws Refusal {
    if (handed == null || !handed.equals(field)) throw new Refusal(Refusal.NO_FIELD, "the focus is not in the field this secret is for");
  }

  /** A field that can be set still refuses while its screen is only coming in, so it is asked again for a moment. */
  void setText(boolean sensitive, String text) throws Exception {
    Bundle arguments = new Bundle();
    arguments.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
    long deadline = SystemClock.uptimeMillis() + REFUSES_MS;
    while (true) {
      AccessibilityNodeInfo field = field();
      if (field == null) throw new Refusal(Refusal.NO_FIELD, "no text field has the focus");
      if (sensitive) requireHanded(field);
      else if (!isOfFilledApp(field)) throw elsewhere();
      else if (!filled.equals(field)) throw new Refusal(Refusal.NO_FIELD, "the focus moved to another field");
      if (!sensitive && needsKeys(field, text)) throw new Refusal(Refusal.TEXT_REFUSED, "the field takes this text from a keyboard alone");
      boolean taken = field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments);
      editedAt = SystemClock.uptimeMillis();
      screen.stirred();
      if (taken) break;
      boolean settable = field.getActionList().contains(AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_TEXT);
      if (!settable || editedAt >= deadline) throw new Refusal(Refusal.TEXT_REFUSED, "the field did not take the text");
      SystemClock.sleep(MOVE_MS);
    }
    sent = true;
  }

  /**
   * Whether a field would take a text that is set for more than what a person can type. A web page does not enforce a
   * `maxlength` on it, and an editable element tells its page nothing of it. Android sets any text in a field for digits, and
   * only keys go through what decides which characters it takes. So what is not plainly for the field is left to that.
   */
  private static boolean needsKeys(AccessibilityNodeInfo field, String text) {
    if (field.getExtras().containsKey(WEB_ROLE)) return true;
    int type = field.getInputType();
    switch (type & InputType.TYPE_MASK_CLASS) {
      case InputType.TYPE_CLASS_NUMBER:
        String sign = (type & InputType.TYPE_NUMBER_FLAG_SIGNED) != 0 ? "-?" : "";
        String fraction = (type & InputType.TYPE_NUMBER_FLAG_DECIMAL) != 0 ? "(\\.[0-9]*)?" : "";
        return !text.matches(sign + "[0-9]*" + fraction + "\\n*");
      case InputType.TYPE_CLASS_PHONE:
        return !text.matches("[0-9*#+N(),/. ;-]*\\n*");
      case InputType.TYPE_CLASS_DATETIME:
        return !text.matches("[0-9apm:/ -]*\\n*");
      default:
        return false;
    }
  }

  /** Pastes, waits for the field to take it, and puts the clipboard back. */
  void paste(int goal, String text) throws Exception {
    AccessibilityNodeInfo field = field();
    CharSequence before = field == null ? null : field.getText();
    android.content.ClipData held = clipboard.clip();
    clipboard.setClipboard(text);
    try {
      key(KeyEvent.KEYCODE_PASTE, 0, goal);
      long deadline = SystemClock.uptimeMillis() + PASTE_MS;
      while (SystemClock.uptimeMillis() < deadline) {
        SystemClock.sleep(MOVE_MS);
        if (field != null && field.refresh() && !Objects.equals(String.valueOf(field.getText()), String.valueOf(before))) break;
      }
      editedAt = SystemClock.uptimeMillis();
    } finally {
      clipboard.setClip(held);
    }
  }

  /**
   * The field that has the focus, or null. A view that draws its own fields may name itself or the field that had the focus
   * before: Chrome never names a field, and Compose names the last one that was read while it had the focus. The fields
   * themselves know. Two that both claim the focus are no answer.
   */
  private AccessibilityNodeInfo field() throws Exception {
    Nodes.dropCache(ui);
    AccessibilityNodeInfo named = ui.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    Nodes.dropCache(ui);
    if (named != null && named.isEditable() && named.isFocused()) return named;
    AccessibilityNodeInfo focused = null;
    for (AccessibilityNodeInfo field : nodes.fields()) {
      if (!field.isFocused()) continue;
      if (focused != null) return null;
      focused = field;
    }
    return focused;
  }

  /** Whether a field is the one a tap is for: the one at the point, or the one that was read as `view`, whatever point it left. */
  private static boolean isAt(AccessibilityNodeInfo field, float x, float y, int view) {
    return view == 0 ? covers(field, x, y) : field.hashCode() == view;
  }

  private static boolean covers(AccessibilityNodeInfo node, float x, float y) {
    return bounds(node).contains((int) x, (int) y);
  }

  private static Rect bounds(AccessibilityNodeInfo node) {
    Rect bounds = new Rect();
    node.getBoundsInScreen(bounds);
    return bounds;
  }
}
