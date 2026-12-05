const { withEntitlementsPlist } = require("expo/config-plugins");

/**
 * Turnless keeps push (aps-environment, for "needs you" and "done" through
 * relay.turnless.sh) but has no Sign in with Apple or app groups: no account sign-in,
 * and the share extension and widgets are removed.
 */
module.exports = function withTurnlessCapabilities(config) {
  return withEntitlementsPlist(config, (modConfig) => {
    delete modConfig.modResults["com.apple.developer.applesignin"];
    delete modConfig.modResults["com.apple.security.application-groups"];
    return modConfig;
  });
};
