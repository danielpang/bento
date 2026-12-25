# Bento for iOS

The native companion runs on iOS and iPadOS 17 or newer. Open `Bento.xcodeproj` in Xcode, select the shared **Bento** scheme and an iOS simulator, and press Run. No third-party Swift packages, generated project, or JavaScript workspace install is needed to build the client. For a physical device, choose your signing team in Xcode (and a unique bundle identifier if needed).

## Connect to Bento

1. Enter the HTTPS origin you use to sign into a hosted Bento server. The server must run in `multi` mode and serve the web device approval page on the same origin.
2. Tap **Sign in**, then **Open browser**. Confirm the device code in the browser, sign into the intended Bento account and approve. Return to the app. The session is saved in the device-only Keychain.
3. If you belong to multiple teams, use the team menu on the Projects screen. Coordinator chat uses Bento's existing beta settings: a team owner or admin allows beta features under Settings → Team and you turn them on under Settings → Account in the web console.
4. Open a project. If its coordinator has not started, send the first message. The app uses the configured coordinator agent if present. Otherwise, enter a CLI (for example `codex`) and a compatible model ID (for example `gpt-5-codex`). The project needs a repository and pipeline stage, and the agent needs working credentials. Set up those prerequisites in Bento on the web. The app is not a project or agent settings editor.

For an on-Mac dev server, follow [the web app setup](../../docs/web-app.md). Use a separate Postgres database, apply migrations, and serve the built web app from the same origin as the API. In a **Debug simulator build only**, you can enter `http://localhost:<port>` or `http://127.0.0.1:<port>`. Match `BETTER_AUTH_URL` to the address you enter. Device and Release builds require HTTPS. Local mode does not offer device sign-in.

## Build and test

```sh
xcodebuild -project apps/ios/Bento.xcodeproj -scheme Bento \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test
```

Substitute an installed simulator or use `-destination 'id=<simulator UUID>'` if the name is ambiguous. The XCTest suite covers device authorization and browser URLs, JSON project and coordinator responses, SSE frames and replay, and transcript reconciliation without a running server.

The app requests the same JSON `board` device scope as the CLI. The server issues an ordinary user session and checks membership, beta access and resource access on its existing routes. The client never consumes a coordinator run grant or calls `/api/project-tools`. While the chat is visible and the app is active, board events trigger snapshot refreshes and the run stream resumes from its last persisted sequence. On foregrounding or reconnect, the app reloads the conversation and replaces live events with the finished run's history. The app shows the server's recent conversation tail; paging, attachments, thread management, push, and offline sync are not included.
