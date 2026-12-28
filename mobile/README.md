# Schoolar Hub UG mobile app (Android & iOS)

Official Capacitor 6 shell for **Schoolar Hub UG**. The app bundles the same pages,
styles, scripts and logo as the website, connects to the live backend at
`https://schoolarhubug.com`, keeps read-only data available when the phone is offline,
shows each sidebar tab as its own page, sends local device notifications for new app
activity, signs users in inside the app, and opens NardoPay checkout in the native
in-app browser.

| Item | Value |
| --- | --- |
| App name | Schoolar Hub UG |
| App / bundle ID | `com.schoolarhubug.app` |
| Version | `1.1.0` (versionCode 2) |
| Android min / target SDK | 22 / 34 |
| Web layer | Capacitor 6.2.4 |
| Live API | `https://schoolarhubug.com/api/*` |
| Android permissions | `INTERNET`, `ACCESS_NETWORK_STATE` plus `POST_NOTIFICATIONS`, `RECEIVE_BOOT_COMPLETED`, `WAKE_LOCK` added by the Local Notifications plugin |

## What is in this folder

```
mobile/
  capacitor.config.json      Capacitor settings (HTTPS scheme, CapacitorHttp, splash, status bar)
  src/mobile-init.js         Mobile runtime injected into every bundled page (offline cache, tab pages,
                             in-app links/sign-in, notifications, NardoPay browser checkout)
  scripts/prepare-web.js     Copies ../public into www/ and injects mobile-init.js into all 16 pages
  scripts/generate-assets.py Generates launcher icons and splash screens from ../public/logo.png
  resources/icon.png         1024px source icon derived from the website logo
  test/                      Browser test for offline and native runtime behaviour (test-only mocks)
  android/                   Native Android project (Gradle 8.2.1, AGP 8.2.1)
  ios/                       Native iOS project (build with Xcode on macOS)
  www/                       Generated web bundle (ignored by git)
  dist/                      Final release APK copies (ignored by git)
```

## How the app works

### Live data

- The app loads its HTML/CSS/JS from the local bundle, so the shell opens without internet.
- `mobile-init.js` only activates inside the native shell (`Capacitor.isNativePlatform()`).
  It rewrites `/api/*` requests to `https://schoolarhubug.com/api/*` and sends them through
  Capacitor's native HTTP bridge (`CapacitorHttp`), so no server-side CORS change is needed.
- Login, registration, payments, chat, quiz submissions and profile changes use the same
  live endpoints and bearer-token session as the website.

### Offline behaviour

- Successful **GET** JSON responses are cached in `localStorage` under
  `schoolarMobileCache:v1:<session-fingerprint>:<api-url>`.
  The fingerprint includes user id, role, school code and a token suffix, so one signed-in
  session cannot read another session's cache. Cache is bounded to 180 entries / ~3.5 MB.
- When a GET fails because the phone is offline, the last saved JSON is returned with an
  offline banner: `Offline - showing saved data synced at HH:MM.`
- If a screen has never been saved, the app returns a clear HTTP 503 JSON error asking the
  user to reconnect and open the screen once.
- All mutations (`POST`, `PUT`, `PATCH`, `DELETE`) require internet. Offline they fail with
  HTTP 503 and: `You are offline. This change was not saved. Reconnect to the internet and try again.`
- When connectivity returns, the banner changes to `Back online - syncing latest data.` and
  hides after a short delay.
- Binary receipt uploads (`ArrayBuffer` / `Blob`) are sent as base64 with CapacitorHttp
  `dataType: "file"` on both Android and iOS. This avoids a Capacitor 6 fetch-shim issue that
  would otherwise corrupt raw binary bodies. Online the server receives the exact file bytes;
  offline the upload is rejected with the same 503 message.

### Native app features

These behaviours are implemented in `mobile/src/mobile-init.js`, so the root website
files in `public/` remain unchanged.

- **Per-tab pages:** Every sidebar link in the six portals (`student`, `parent`, `teacher`,
  `school-admin`, `finance`, `admin`) switches to its own page. Only the selected
  section (plus its related cards, e.g. payout rules/history, parent tips, admin quick
  guide, revoke funds) is shown, so users no longer scroll through one long page.
  Supporting unlabelled cards are grouped with their logical tab. Deep links such as
  `student.html#withdrawals` open that tab directly, the active link is marked with
  `aria-current="page"`, and switching tabs scrolls to the top. Hash navigation and the
  Android back button stay in sync.
- **In-app sign-in and local links:** Links to `schoolarhubug.com` pages and the
  `schools` / `payments` / `partnership` subdomains are rewritten to the bundled local
  pages (query strings like `?school=SCH-001` are preserved). Clicking them keeps the
  user inside the app; login posts to the live `/api/auth/login` endpoint and opens the
  portal locally instead of visiting the website in an external browser.
- **NardoPay checkout:** `window.open` is adapted for the Capacitor WebView. The
  existing checkout flow (which opens `about:blank` synchronously and then assigns
  `tab.location.href`) is intercepted and the checkout URL is opened with
  `@capacitor/browser` (Chrome Custom Tabs on Android, `SFSafariViewController` on iOS).
  Direct `window.open(checkoutUrl)` calls are handled the same way. Pending-deposit
  storage (`schoolarPendingDeposit` / `schoolarPendingSubscription`), status polling,
  return toasts and subscription checkout continue to work; closing the browser nudges
  the pending payment poll immediately.
- **Notifications:** `@capacitor/local-notifications` is used to create the
  `schoolar_updates` channel (Android), request permission when a signed-in user opens
  a portal, and show device notifications when new data arrives from the live API:
  incoming chat messages, newly published quizzes, confirmed/failed NardoPay payments
  and subscriptions, new or updated withdrawal requests, and pending account approvals.
  Notifications are deduplicated per session/device and tapping one opens the relevant
  portal tab. The app has no remote push service configured; notifications are generated
  by the app while it is running and polling the live API. Notification permission is
  requested at runtime on Android 13+ and iOS.

### Branding and permissions

- Launcher icons (legacy, round and Android adaptive foreground), Android splash screens for
  all densities/orientations, the iOS app icon and iOS splash image are generated from
  `public/logo.png` without altering the logo.
- App colours match the site palette (`#0D7F8F`, `#0D2F70`, `#1E9B52`, `#F5F6F8`).
- Android blocks cleartext traffic (`usesCleartextTraffic="false"`, `allowMixedContent: false`).
- iOS `Info.plist` includes camera/photo-library purpose strings for optional receipt capture
  and declares `ITSAppUsesNonExemptEncryption = false` (standard HTTPS only).

## Prerequisites

- Node.js 18+ and npm
- JDK 17 (JAVA_HOME set)
- Android SDK platform 34 and build-tools 34.0.0 (`ANDROID_HOME` or `ANDROID_SDK_ROOT` set)
- Python 3 + Pillow (only when regenerating icons/splash; optional)
- macOS + Xcode + CocoaPods (only for building the iOS app)

## Build commands

Run everything from `mobile/`:

```powershell
npm install
npm run prepare:web          # copy ../public -> www and inject mobile-init.js
npm run test:offline         # browser test of offline cache, paging, links, notifications and checkout
npm run sync:android         # prepare web + copy into android project
cd android
.\gradlew.bat assembleRelease
```

The signed release APK is written to:

`android/app/build/outputs/apk/release/app-release.apk`

Other scripts:

```powershell
npm run assets               # regenerate Android/iOS icons and splash from public/logo.png
npm run sync:ios             # prepare web + copy into ios/App/App/public
npm run build:android:release
```

`npm run test:offline` needs a local Chrome or Edge (puppeteer-core is used from the global
npm modules, or set `CHROME_PATH`). It serves `www/` locally, injects test-only mocks
(`test/mock-runtime.js`) and checks:

1. Online dashboard loads from `https://schoolarhubug.com` API calls.
2. Online GET responses are cached with the session fingerprint.
3. Raw receipt uploads (`ArrayBuffer` and `Blob`) reach the native bridge byte-for-byte.
4. Local notifications are scheduled for new chat messages, quizzes, confirmed payments and withdrawal updates.
5. Sidebar tabs switch isolated portal pages without long scrolling (student integration flow).
6. NardoPay checkout opens through the native Browser plugin instead of `about:blank`.
7. Site links and sign-in stay inside the app: schools page link opens bundled `login.html`
   and signed-in session lands on the student portal.
8. Offline reload renders the saved dashboard and shows the offline banner.
9. Cached GETs are served offline; uncached GETs and all mutations (JSON and binary) return 503 JSON.
10. Cache is isolated between tokens/users.
11. The back-online banner appears and auto-hides.
12. All six portals have one isolated page per sidebar tab (37 tabs checked).
13. No uncaught page errors.

## Android release signing

Release signing is configured through `android/keystore.properties` (ignored by git). If that
file is absent, Gradle builds an unsigned release APK.

Generated local signing material (do **not** commit, and back it up somewhere safe):

- `android/keystore/schoolarhub-release.jks`
- `android/keystore.properties`
- Key alias: `schoolarhub`, RSA 4096-bit, validity 10,000 days

If you need to recreate it on another machine:

```powershell
keytool -genkeypair -keystore android\keystore\schoolarhub-release.jks -alias schoolarhub `
  -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Schoolar Hub UG, OU=Mobile, O=Schoolar Hub UG, L=Kampala, C=UG"
```

Then create `android/keystore.properties`:

```properties
storeFile=keystore/schoolarhub-release.jks
storePassword=<your-password>
keyAlias=schoolarhub
keyPassword=<your-password>
```

Losing this keystore means future updates cannot be published under the same signing
identity on Google Play. Keep a secure backup.

Verify a built APK:

```powershell
& "$env:ANDROID_HOME\build-tools\34.0.0\apksigner.bat" verify --verbose --print-certs android\app\build\outputs\apk\release\app-release.apk
& "$env:ANDROID_HOME\build-tools\34.0.0\aapt.exe" dump badging android\app\build\outputs\apk\release\app-release.apk
```

Expected release signing certificate SHA-256 (this build):
`30b159715674c2cf381a1105803cb6086de3477d262bd0707cedf84c8986cf15`

## iOS build (requires macOS)

The iOS project is complete and web-synced, but can only be compiled and signed on macOS
(this Windows machine has no Xcode/CocoaPods). On a Mac:

```bash
cd mobile
npm install
npm run sync:ios
cd ios/App
pod install
open App.xcworkspace
```

`ios/App/Podfile` already includes the `CapacitorBrowser` and `CapacitorLocalNotifications`
pods alongside the existing SplashScreen and StatusBar pods; `pod install` adds them to the
workspace.

In Xcode:

1. Select the **App** target → **Signing & Capabilities** → choose your Apple Developer team.
2. Confirm bundle identifier `com.schoolarhubug.app` (change it in `App.xcodeproj` first if
   your account uses a different identifier).
3. Pick a device or simulator and run, or use **Product → Archive** for App Store / TestFlight.
4. App icon (1024px) and splash image are already in `Assets.xcassets`; `Info.plist` already
   has display name, camera/photo usage text and `ITSAppUsesNonExemptEncryption = false`.
5. Minimum iOS deployment target is 13.0.

## Current verification status

- Android release build `1.1.0` (versionCode 2) succeeds; APK is signed with v1+v2 schemes
  and verified with `apksigner` and `aapt`. Build outputs:
  - `android/app/build/outputs/apk/release/app-release.apk`
  - `dist/SchoolarHubUG-1.1.0.apk`
  - SHA-256: `06249c2cd8be6f6933daf7d2e3750618e4f5892e459da9052da8bc6875075be8`
- The APK bundles 32 web assets and 16/16 HTML pages with `mobile-init.js` injected,
  all 15 launcher icons and 11 splash screens, the `ic_stat_schoolar` notification icon,
  merged `POST_NOTIFICATIONS`, `BrowserControllerActivity` and notification receivers.
- The browser test suite passes 13/13 checks with mocked native plugins (including all
  six portals and 37 tabs).
- Not yet tested on a physical Android device/emulator or an iOS device/simulator because
  none is available in this environment. Before publishing, install the APK on a real phone,
  confirm sign-in, notifications permission/channel delivery, tab paging, NardoPay browser
  checkout and one online read/write flow, then test opening the app in airplane mode.
