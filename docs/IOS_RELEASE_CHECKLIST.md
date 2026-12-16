# iOS audit and release checklist

The iOS app is a Capacitor shell: `capacitor.config.json` points `server.url`
at `https://conver.services/app`, so the native app runs whatever the web
server is serving. This audit covers the files in `ios/`, `capacitor.config.json`
and `codemagic.yaml`. It was done by reading the code. No build was run, and
nothing was sent to TestFlight or the App Store.

## Findings

| # | Area | Finding | Status |
|---|------|---------|--------|
| 1 | Web cache (`AppDelegate.swift`) | The cache-clearing call is asynchronous, and the web view is created in `SceneDelegate` without waiting for it, so on a cold start the old cached page could still load. | **Fixed on the server**: `/`, `/app` and every `.html` now send `Cache-Control: no-cache`, so the web view revalidates whatever the native code does (`scripts/api-integration.cjs` checks it). The native clearing is kept as a second layer. |
| 2 | Camera purpose string (`Info.plist`) | It said the camera was only for profile photos. Real-time practice also uses it (on-device face-mesh analysis). App Review rejects purpose strings that do not match use. | **Fixed**: reworded. |
| 3 | Privacy manifest | `ios/App/App` has no `PrivacyInfo.xcprivacy`. Capacitor's Swift packages ship their own, but App Store Connect privacy answers must declare audio, email and user content shared with service providers. | **Template ready** in `docs/ios/PrivacyInfo.xcprivacy`. Add it in Xcode (drag it into the App target, "Copy items if needed", target membership App) and confirm the App Store Connect privacy labels match the privacy policy. Not added to the project file automatically, because the result can only be checked with an Xcode build. |
| 4 | Capacitor security advisory | `npm audit` reported a critical advisory for `@capacitor/ios` < 8.7 (remote content loaded at the app origin). | **Fixed in `package-lock.json`** (8.7.1). The build's `npx cap sync ios` regenerates `CapApp-SPM/Package.swift`, which still pins `capacitor-swift-pm` 8.5.0 in the repository. Check after the next build that it says 8.7.1. |
| 5 | `CapApp-SPM/Package.swift` | It was generated on Windows (backslash paths). `cap sync` on the Mac build machine regenerates it, so the build works, but a local Xcode open without syncing first will not resolve packages. | Run `npx cap sync ios` before opening Xcode locally. |
| 6 | Audio session | `AppDelegate` activates `.playAndRecord` at launch and on every foreground. This stops other apps' audio (music, podcasts) when Conver opens, even before the person practises. | Product decision: activating only when a voice feature starts would need a small Capacitor plugin. Left as is. |
| 7 | `NSMotionUsageDescription` | Says motion data powers haptics. No code reads motion sensors, and haptics need no permission. | Harmless, but consider removing the key. |
| 8 | `codemagic.yaml` | It uses `npm install`, not `npm ci`, so the lockfile is not enforced, and `xcode: latest` changes under you. TestFlight and App Store submission are both off (`submit_to_* : false`). Builds run only on `v*` tags. | Consider `npm ci` and a pinned Xcode version. Not changed here, because editing the native pipeline without a build to check it is a risk. |
| 9 | Remote dependency | Every launch needs `conver.services`. If the server or DNS is down, the app shows the splash with no offline message. | Known limitation of the remote-URL design. |
| 10 | Entitlements | Only `game-center = false`. No push, no associated domains. | OK. Password-reset and verification links open in Safari, not the app. If you want them to open in the app, that needs associated domains plus an `apple-app-site-association` file. |

## Physical-device checklist (iPhone, latest iOS and one older)

Do these with a test account, never a real customer's.

1. Fresh install: the splash hides, sign-in appears, and nothing is cached from an older build.
2. Sign up, open the verification email on the phone, and sign in.
3. Forgot password: open the link (it opens in Safari), choose a new password, then sign in in the app with it.
4. Microphone permission prompt: the wording is right, and denying it shows an explanation rather than a frozen screen.
5. Spoken answer in Practice: the transcript appears, auto-submit works, and feedback arrives.
6. Turn the silent switch ON and repeat step 5: the coach is still heard (this checks the audio session).
7. Live voice conversation (Voice, Debate, Cold Open): it connects, you can interrupt, it ends at the time limit, and the session saves.
8. Background the app mid-session for a minute, then return: no crash, the session recovers or ends cleanly, and you are still signed in.
9. Leave the app for over an hour, then use it: the token refreshes and saves still work.
10. Real-time video practice: the camera prompt shows the new wording, and the face-mesh feedback appears.
11. Profile photo: camera and photo-library prompts, and the photo saves.
12. Export My Data downloads and opens. Delete Account works on a disposable account and returns to sign-in.
13. Airplane mode at launch: note what the person sees (finding 9).
14. Deploy a visible web change, then relaunch the app: the change appears without reinstalling (finding 1).
15. VoiceOver: sign-in, the main navigation, and the delete dialog can be operated.
