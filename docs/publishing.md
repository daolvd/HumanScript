# Publish the IDE plugins

**English** · [Tiếng Việt](publishing.vi.md) · [Documentation](README.md)

[The 0.1.0 preview](releases.md) contains local-install packages. For a store submission, use the publisher/vendor identity controlled by the project owner and record the approved license terms. The VS Code preview manifest uses publisher `local` and declares `UNLICENSED`. Build a new VSIX using the real publisher ID before uploading. Maintain the same publisher and extension name for subsequent releases.

## Visual Studio Marketplace

1. Sign in to **Manage Publishers & Extensions**, create the publisher, and grant upload access to the account that will submit the package.
2. Update `tools/vscode-humanscript/package.json` with the publisher ID, approved license and release version. Update the lockfile and include the approved license in the package. From that directory run `npm ci` and `npx @vscode/vsce package`. Install the resulting VSIX in a clean profile and test it with the matching CLI.
3. In the publisher portal choose **New extension → Visual Studio Code** and upload the resulting `.vsix`. Complete the listing and check validation status.
4. For automated updates, configure a Trusted Publishing policy for the GitHub Actions workflow in the Marketplace portal. Grant the workflow job `contents: read` and `id-token: write`, then publish from the extension directory with `npx @vscode/vsce publish --oidc`. Increase the version for every update. Microsoft retired global PATs on December 1, 2026.

[Publisher portal](https://marketplace.visualstudio.com/manage) · [Microsoft publishing documentation](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)

## JetBrains Marketplace

1. Sign in with a JetBrains Account, set up the vendor profile, and accept the Developer Agreement. Select the distribution terms and prepare the plugin description.
2. Keep the plugin ID `dev.humanscript.idea` stable. Verify the version and IDE build range in `tools/intellij-humanscript/build.gradle.kts`. With JDK 21 and Gradle 9, run `gradle clean test buildPlugin verifyPluginStructure` from the plugin directory. Test the ZIP from `build/distributions/` in an IDEA 2025.3.2 sandbox. Before expanding the compatibility range, run Plugin Verifier against the additional IDE builds.
3. Select **Upload Plugin** in JetBrains Marketplace and submit the ZIP for review. Prepare the license and compatibility information and follow the [plugin signing guide](https://plugins.jetbrains.com/docs/intellij/plugin-signing.html) before submission.
4. After the first manual upload, submit updates from the plugin page or configure Gradle's `intellijPlatform.publishing.token` from a secret environment variable such as `PUBLISH_TOKEN`, then run `gradle publishPlugin`. Keep the token outside version control.

[JetBrains first upload](https://plugins.jetbrains.com/docs/marketplace/uploading-a-new-plugin.html) · [Gradle publishing](https://plugins.jetbrains.com/docs/intellij/publishing-plugin.html)
