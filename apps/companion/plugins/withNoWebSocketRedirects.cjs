const { withMainApplication } = require('expo/config-plugins');

const IMPORT_STATEMENT_KT = 'import com.facebook.react.modules.websocket.WebSocketModule';
const IMPORT_STATEMENT_JAVA = 'import com.facebook.react.modules.websocket.WebSocketModule;';
const MARKER_COMMENT =
  '// farmslot: disable WebSocket redirects so wss:// never downgrades to ws://';

const KOTLIN_SNIPPET = `    ${MARKER_COMMENT}
    WebSocketModule.setCustomClientBuilder { builder ->
      builder.followRedirects(false)
      builder.followSslRedirects(false)
    }`;

const JAVA_SNIPPET = `    ${MARKER_COMMENT}
    WebSocketModule.setCustomClientBuilder(builder -> {
      builder.followRedirects(false);
      builder.followSslRedirects(false);
    });`;

/**
 * Android React Native's WebSocketModule uses OkHttp with followRedirects and followSslRedirects
 * enabled by default. Without disabling both, a wss:// password exchange endpoint could redirect
 * to cleartext ws:// before JS onopen sends the password.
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
  if (
    contents.includes('WebSocketModule.setCustomClientBuilder') &&
    contents.includes('followRedirects(false)') &&
    contents.includes('followSslRedirects(false)')
  ) {
    return contents;
  }

  const isJava = language === 'java';
  const importStatement = isJava ? IMPORT_STATEMENT_JAVA : IMPORT_STATEMENT_KT;
  const snippet = isJava ? JAVA_SNIPPET : KOTLIN_SNIPPET;

  let updated = contents;
  if (!updated.includes(importStatement)) {
    const packageMatch = updated.match(/^package\s+[^\n]+\n/m);
    if (!packageMatch) {
      throw new Error(
        'withNoWebSocketRedirects could not find package declaration in MainApplication.',
      );
    }
    const insertAt = packageMatch.index + packageMatch[0].length;
    updated = `${updated.slice(0, insertAt)}${importStatement}\n${updated.slice(insertAt)}`;
  }

  const onCreateAnchor = isJava ? /super\.onCreate\(\);/ : /super\.onCreate\(\)/;
  const anchorMatch = updated.match(onCreateAnchor);
  if (!anchorMatch) {
    throw new Error('withNoWebSocketRedirects could not find super.onCreate() in MainApplication.');
  }
  const insertAt = anchorMatch.index + anchorMatch[0].length;
  return `${updated.slice(0, insertAt)}\n${snippet}${updated.slice(insertAt)}`;
}

module.exports.applyNoWebSocketRedirects = applyNoWebSocketRedirects;
