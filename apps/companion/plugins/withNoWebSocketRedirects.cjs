const { withMainApplication } = require('expo/config-plugins');

const KOTLIN_IMPORTS = [
  'import com.facebook.react.ReactPackage',
  'import com.facebook.react.bridge.NativeModule',
  'import com.facebook.react.bridge.ReactApplicationContext',
  'import com.facebook.react.bridge.ReactContextBaseJavaModule',
  'import com.facebook.react.modules.websocket.WebSocketModule',
  'import com.facebook.react.uimanager.ViewManager',
];

const JAVA_IMPORTS = [
  'import com.facebook.react.ReactPackage;',
  'import com.facebook.react.bridge.NativeModule;',
  'import com.facebook.react.bridge.ReactApplicationContext;',
  'import com.facebook.react.bridge.ReactContextBaseJavaModule;',
  'import com.facebook.react.modules.websocket.WebSocketModule;',
  'import com.facebook.react.uimanager.ViewManager;',
  'import java.util.Collections;',
  'import java.util.HashMap;',
  'import java.util.List;',
  'import java.util.Map;',
];

const MARKER_COMMENT =
  '// farmslot: disable WebSocket redirects so wss:// never downgrades to ws://';

const KOTLIN_ON_CREATE_SNIPPET = `    ${MARKER_COMMENT}
    WebSocketModule.setCustomClientBuilder { builder ->
      builder.followRedirects(false)
      builder.followSslRedirects(false)
    }
    FarmslotWebSocketSecurity.redirectsDisabled = true`;

const JAVA_ON_CREATE_SNIPPET = `    ${MARKER_COMMENT}
    WebSocketModule.setCustomClientBuilder(builder -> {
      builder.followRedirects(false);
      builder.followSslRedirects(false);
    });
    FarmslotWebSocketSecurity.redirectsDisabled = true;`;

const KOTLIN_NATIVE_MODULE = `
private object FarmslotWebSocketSecurity {
  @Volatile var redirectsDisabled: Boolean = false
}

private class FarmslotWebSocketSecurityModule(
  reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
  override fun getName(): String = "FarmslotWebSocketSecurity"

  override fun getConstants(): Map<String, Any> =
    mapOf("redirectsDisabled" to FarmslotWebSocketSecurity.redirectsDisabled)
}

private class FarmslotWebSocketSecurityPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(FarmslotWebSocketSecurityModule(reactContext))

  override fun createViewManagers(
    reactContext: ReactApplicationContext,
  ): List<ViewManager<*, *>> = emptyList()
}
`;

const JAVA_NATIVE_MODULE = `
final class FarmslotWebSocketSecurity {
  static volatile boolean redirectsDisabled = false;
}

final class FarmslotWebSocketSecurityModule extends ReactContextBaseJavaModule {
  FarmslotWebSocketSecurityModule(ReactApplicationContext reactContext) {
    super(reactContext);
  }

  @Override
  public String getName() {
    return "FarmslotWebSocketSecurity";
  }

  @Override
  public Map<String, Object> getConstants() {
    Map<String, Object> constants = new HashMap<>();
    constants.put("redirectsDisabled", FarmslotWebSocketSecurity.redirectsDisabled);
    return constants;
  }
}

final class FarmslotWebSocketSecurityPackage implements ReactPackage {
  @Override
  public List<NativeModule> createNativeModules(ReactApplicationContext reactContext) {
    return Collections.singletonList(new FarmslotWebSocketSecurityModule(reactContext));
  }

  @Override
  public List<ViewManager> createViewManagers(ReactApplicationContext reactContext) {
    return Collections.emptyList();
  }
}
`;

/**
 * Android React Native's WebSocketModule uses OkHttp with followRedirects and followSslRedirects
 * enabled by default. Without disabling both, a wss:// password exchange endpoint could redirect
 * to cleartext ws:// before JS onopen sends the password.
 *
 * This plugin also compiles a tiny native module (`FarmslotWebSocketSecurity`) into MainApplication
 * exposing `redirectsDisabled = true` ONLY after the custom OkHttp builder is installed, so JS can
 * verify native redirect protection directly (even on dev clients that override Updates.runtimeVersion).
 */
module.exports = function withNoWebSocketRedirects(config) {
  return withMainApplication(config, (config) => {
    config.modResults.contents = applyNoWebSocketRedirects(
      config.modResults.contents,
      config.modResults.language,
    );
    return config;
  });
};

function applyNoWebSocketRedirects(contents, language = 'kt') {
  const isJava = language === 'java';
  const imports = isJava ? JAVA_IMPORTS : KOTLIN_IMPORTS;
  const onCreateSnippet = isJava ? JAVA_ON_CREATE_SNIPPET : KOTLIN_ON_CREATE_SNIPPET;
  const nativeModuleDecl = isJava ? JAVA_NATIVE_MODULE : KOTLIN_NATIVE_MODULE;

  let updated = contents;

  const missingImports = imports.filter((statement) => !updated.includes(statement));
  if (missingImports.length > 0) {
    const packageMatch = updated.match(/^package\s+[^\n]+\n/m);
    if (!packageMatch) {
      throw new Error(
        'withNoWebSocketRedirects could not find package declaration in MainApplication.',
      );
    }
    const insertAt = packageMatch.index + packageMatch[0].length;
    updated = `${updated.slice(0, insertAt)}${missingImports.join('\n')}\n${updated.slice(insertAt)}`;
  }

  if (
    !updated.includes('WebSocketModule.setCustomClientBuilder') ||
    !updated.includes('followRedirects(false)') ||
    !updated.includes('followSslRedirects(false)') ||
    !updated.includes('FarmslotWebSocketSecurity.redirectsDisabled = true')
  ) {
    const onCreateAnchor = isJava ? /super\.onCreate\(\);/ : /super\.onCreate\(\)/;
    const anchorMatch = updated.match(onCreateAnchor);
    if (!anchorMatch) {
      throw new Error(
        'withNoWebSocketRedirects could not find super.onCreate() in MainApplication.',
      );
    }
    const insertAt = anchorMatch.index + anchorMatch[0].length;
    updated = `${updated.slice(0, insertAt)}\n${onCreateSnippet}${updated.slice(insertAt)}`;
  }

  if (!updated.includes('FarmslotWebSocketSecurityPackage()')) {
    const pkgAnchor = isJava
      ? /List<ReactPackage>\s+packages\s*=\s*new\s+PackageList\(this\)\.getPackages\(\);/
      : /PackageList\(this\)\.packages\.apply\s*\{/;
    const pkgMatch = updated.match(pkgAnchor);
    if (!pkgMatch) {
      throw new Error(
        'withNoWebSocketRedirects could not find PackageList(this) registration in MainApplication.',
      );
    }
    const insertAt = pkgMatch.index + pkgMatch[0].length;
    const registration = isJava
      ? '\n      packages.add(new FarmslotWebSocketSecurityPackage());'
      : '\n          add(FarmslotWebSocketSecurityPackage())';
    updated = `${updated.slice(0, insertAt)}${registration}${updated.slice(insertAt)}`;
  }

  if (!updated.includes('class FarmslotWebSocketSecurityModule')) {
    updated = `${updated.trimEnd()}\n${nativeModuleDecl}`;
  }

  return updated;
}

module.exports.applyNoWebSocketRedirects = applyNoWebSocketRedirects;
