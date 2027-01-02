package dev.e2e.android;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.content.res.Resources;
import android.os.Build;
import android.os.LocaleList;
import android.view.accessibility.AccessibilityWindowInfo;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/**
 * Gives the role descriptions of Compose, React Native, and Material in English. An app takes them from its own resources, in
 * the language of its window, so the same resources tell which role a word stands for.
 */
final class Roles {
  private static final int MOST_KEPT = 32;
  /** The name of each string, and its words in English. */
  private static final String[][] STRINGS = {
    {"tab", "Tab"},
    {"switch_role", "Switch"},
    {"item_view_role_description", "Tab"},
    {"rn_tab_description", "Tab"},
    {"tablist_description", "Tab List"},
    {"radiogroup_description", "Radio Group"},
    {"link_description", "Link"},
    {"menuitem_description", "Menu Item"},
    {"menu_description", "Menu"},
    {"menubar_description", "Menu Bar"},
    {"toolbar_description", "Tool Bar"},
    {"alert_description", "Alert"},
    {"combobox_description", "Combo Box"},
    {"progressbar_description", "Progress Bar"},
    {"scrollbar_description", "Scroll Bar"},
    {"spinbutton_description", "Spin Button"},
    {"summary_description", "Summary"},
    {"timer_description", "Timer"},
    {"header_description", "Heading"},
    {"image_description", "Image"},
    {"imagebutton_description", "Button, Image"},
    {"button_description", "Button"},
  };
  private static final Set<String> ENGLISH = new TreeSet<>(String.CASE_INSENSITIVE_ORDER);

  static {
    for (String[] string : STRINGS) ENGLISH.add(string[1]);
  }

  private final Host host;
  /** By the file of the app, which is another one after each install, and the languages. */
  private final Map<String, Map<String, String>> kept = new LinkedHashMap<String, Map<String, String>>(16, 0.75f, true) {
    @Override
    protected boolean removeEldestEntry(Map.Entry<String, Map<String, String>> eldest) {
      return size() > MOST_KEPT;
    }
  };

  Roles(Host host) {
    this.host = host;
  }

  /** The words of one window, for one read of it. */
  Words in(AccessibilityWindowInfo window) {
    return new Words(window);
  }

  final class Words {
    private final AccessibilityWindowInfo window;
    /** By package, since a window can show views of another app. */
    private final Map<String, Map<String, String>> owners = new HashMap<>();

    private Words(AccessibilityWindowInfo window) {
      this.window = window;
    }

    /** The role in English, or as the app gave it when its resources do not tell. */
    CharSequence english(CharSequence role, CharSequence owner) {
      if (role == null || owner == null || role.length() == 0 || ENGLISH.contains(role.toString())) return role;
      String name = owner.toString();
      Map<String, String> words = owners.get(name);
      if (words == null) {
        words = find(name);
        owners.put(name, words);
      }
      String english = words.get(role.toString());
      return english == null ? role : english;
    }

    /** Empty when the app cannot be looked into: a tree with a role in another language is better than none. */
    private Map<String, String> find(String owner) {
      try {
        return Roles.this.find(owner, locales(window));
      } catch (Exception | LinkageError unknown) {
        return new HashMap<>();
      }
    }
  }

  /** What the app shows the window in, which can differ from the language of the device. Android tells it from 14 on. */
  private static LocaleList locales(AccessibilityWindowInfo window) throws ReflectiveOperationException {
    LocaleList own = Build.VERSION.SDK_INT >= 34 ? window.getLocales() : null;
    // The default of this process stays what it was when the language of the device changes.
    return own == null || own.isEmpty() ? Device.configuration().getLocales() : own;
  }

  private Map<String, String> find(String owner, LocaleList locales) throws Exception {
    Context context = host.context();
    ApplicationInfo app = context.getPackageManager().getApplicationInfo(owner, 0);
    String key = app.sourceDir + '\n' + locales.toLanguageTags();
    Map<String, String> words = kept.get(key);
    if (words == null) {
      Resources res = resources(context, app, locales);
      String resourceOwner = owner;
      if (app.labelRes != 0) {
        try {
          resourceOwner = res.getResourcePackageName(app.labelRes);
        } catch (Resources.NotFoundException ignored) {
          // Fall back to the installed package name.
        }
      }
      words = read(res, resourceOwner);
      kept.put(key, words);
    }
    return words;
  }

  private static Resources resources(Context context, ApplicationInfo app, LocaleList locales) throws PackageManager.NameNotFoundException {
    Configuration configuration = new Configuration();
    configuration.setLocales(locales);
    if (Build.VERSION.SDK_INT >= 31) return context.getPackageManager().getResourcesForApplication(app, configuration);
    Context other = context.createPackageContext(app.packageName, 0);
    if (!app.sourceDir.equals(other.getApplicationInfo().sourceDir)) {
      throw new PackageManager.NameNotFoundException(app.packageName);
    }
    return other.createConfigurationContext(configuration).getResources();
  }

  private static Map<String, String> read(Resources resources, String owner) {
    Map<String, String> words = new HashMap<>();
    // Slovenian has one word for a menu and a menu bar, which then tells neither.
    Set<String> shared = new HashSet<>();
    for (String[] string : STRINGS) {
      CharSequence local = resources.getText(resources.getIdentifier(string[0], "string", owner), null);
      if (local == null || local.length() == 0) continue;
      String other = words.put(local.toString(), string[1]);
      if (other != null && !other.equals(string[1])) shared.add(local.toString());
    }
    words.keySet().removeAll(shared);
    return words;
  }
}
