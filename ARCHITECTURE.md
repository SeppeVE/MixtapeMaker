# Mixtape Maker — Architecture & Project Map

A guide to where everything lives and how the pieces fit together. Read this
before touching the code; keep it updated when you add a page, table, store
or third-party service.

Related docs:

- `README.md` — feature overview and getting started
- `SUPABASE_SETUP.md` — every SQL statement the database needs, in order
- `DEPLOYMENT.md` — Vercel setup and environment variables
- `GOOGLE_AUTH_SETUP.md` — Google sign-in configuration

---

## 1. Stack at a glance

| Layer | What | Notes |
| --- | --- | --- |
| Framework | **Nuxt 4** (Vue 3, `<script setup>` + TypeScript) | Hybrid rendering: some routes prerendered, some SSR, some client-only |
| State | **Pinia** stores in `app/stores/` | Auth, profile, current mixtape, J-card library, UI (toasts/modals) |
| UI kit | **@nuxt/ui** (only `UPagination` is used) + hand-written CSS | Retro "paper & cassette" design tokens live in `app/assets/css/App.css` |
| Rich text | **Tiptap** | J-card panel editor (`ContentEditor.vue`) |
| Backend | **Supabase** | Postgres + Row Level Security, Auth (email + Google), Storage buckets |
| Server routes | **Nitro** (`server/`) | A Spotify search proxy with an in-memory rate limiter, plus a dev-only route that saves starter J-card presets |
| External APIs | Spotify (search via server, export via user PKCE token), Cloudflare Turnstile (captcha), Vercel Analytics | |
| PDF export | `html-to-image` + `pdf-lib` | Renders the J-card DOM to PNG, embeds in a PDF |
| Fonts | Self-hosted via **Fontsource** | `app/assets/css/fonts.css`; nothing is fetched from Google |
| Profanity | `obscenity` | `app/utils/profanity.ts`, client-side only |
| Hosting | **Vercel** | Nitro's Vercel preset, no `vercel.json` needed |

There is no test suite and type-checking is disabled in `nuxt.config.ts`
(`typescript.typeCheck: false`). The verification loop is `npm run build`
plus manual testing.

---

## 2. Directory layout

```
.
├── app/                     Nuxt app (compatibilityVersion 4 → everything under app/)
│   ├── app.vue              Root: <NuxtLayout><NuxtPage/></NuxtLayout>
│   ├── layouts/default.vue  Wraps every page with AuthModal, FeedbackModal, UnsavedChangesModal, SuccessModal, Toast
│   ├── pages/               File-based routes (see §3)
│   ├── components/          Auto-imported by *filename only* (no folder prefix)
│   │   ├── auth/            AuthModal, TurnstileWidget
│   │   ├── explore/         One component per Explore tab (mixtapes, J-cards)
│   │   ├── feedback/        FeedbackModal
│   │   ├── home/            Landing-page sections + HomeFooter (Main / Rail)
│   │   ├── jcard/           Designer, previews, printables, settings, library grid
│   │   │   └── parts/       One component per physical panel of the J-card
│   │   ├── mixtape/         MixtapeDetailView (shared by explore + share pages)
│   │   ├── notifications/   NotificationModal ("What's new" popup)
│   │   ├── spotify/         ExportToSpotify button
│   │   ├── tape/            Cassette SVG, editor side lists, read-only side lists
│   │   ├── ui/              NavBar, SearchBar, Toast, SuccessModal, UnsavedChangesModal, AuthorByline, Floaters
│   │   └── ExplorePagination.vue
│   ├── stores/              Pinia stores (see §5)
│   ├── composables/         useCopyToLibrary — the auth-gated "copy to my library" flow
│   ├── utils/               Plain TS modules: DB access, Spotify, PDF, helpers (see §6)
│   ├── plugins/auth.client.ts   Boots the auth + profile stores, replays a parked copy (§9)
│   ├── presets/jcards/      Starter J-card presets as JSON (one file per preset)
│   ├── types/index.ts       All shared TS interfaces (Song, Mixtape, JCard, Profile…)
│   └── assets/
│       ├── css/             One file per feature, aggregated by index.css (see §8)
│       └── images/          Placeholder art + icons
├── server/
│   ├── api/spotify/search.get.ts   GET /api/spotify/search?q= (Spotify proxy)
│   ├── api/dev/jcard-presets.*.ts   Dev only: save (post) / delete a starter preset in app/presets/jcards/
│   └── utils/rateLimit.ts          Fixed-window in-memory limiter
├── public/                  Static files: favicons, og-image, robots.txt, sitemap.xml
├── nuxt.config.ts           Modules, route rules, runtime config, <head> metadata
├── SUPABASE_SETUP.md        The database schema, as runnable SQL
└── .env.example             Every environment variable the app reads
```

**Component auto-import:** `nuxt.config.ts` sets `components: [{ path: '~/components', pathPrefix: false }]`,
so `app/components/jcard/JCardPreview.vue` is used as `<JCardPreview>`, not
`<JcardJCardPreview>`. Filenames must therefore be unique across all folders.

---

## 3. Routes (pages) and how each renders

Rendering mode is set per route in `nuxt.config.ts` → `routeRules`.
"Client-only" pages never run on the server, which is how browser-only code
(Tiptap, `localStorage`, `FontFace`, `html-to-image`) stays off Nitro.

| Route | File | Render | What it does |
| --- | --- | --- | --- |
| `/` | `pages/index.vue` | prerender | Landing page: hero, feature bar, sections, CTA with recent tapes, footer. Mounts `<NotificationModal>`. |
| `/mixtape` | `pages/mixtape.vue` | client | The editor: Spotify search, Side A/B lists with drag-reorder, cassette preview, save/public/share. |
| `/library` | `pages/library.vue` | client | Two tabs (`?tab=jcards`): cloud mixtapes (public toggle, share link, delete) and the J-card grid. |
| `/cards/designer` | `pages/cards/designer.vue` | client | J-card designer; wraps `<JCardView>` with the store's `activeCard`. Measures whether the previews fit above the footer and, if not, pushes the footer below the fold. |
| `/explore` | `pages/explore/index.vue` | SSR | Two tabs (`?tab=jcards`), one component each: public mixtapes and public J-cards, with title search + pagination and author bylines. Tab, query and page all live in the URL so Back from a detail page restores the view. |
| `/explore/:id` | `pages/explore/[id].vue` | SSR | One public mixtape + author + public J-cards linked to it. 404 if private. |
| `/share/:token` | `pages/share/[token].vue` | SSR | A mixtape by share token, public or not. Same view component as explore. |
| `/user/:username` | `pages/user/[username].vue` | SSR | Public profile: avatar, bio, public mixtapes and J-cards, or the "private" notice. |
| `/jcard/:id` | `pages/jcard/[id].vue` | SSR | A single public J-card, read-only, with a link to its mixtape and to the card it was copied from. Actions: PDF export (paper size picked per export), plus Edit for the owner or "Copy to my library" for everyone else. |
| `/profile` | `pages/profile.vue` | client | Own dashboard: picture, username, bio, privacy, sign out, delete account. |
| `/admin` | `pages/admin.vue` | client | Post/delete site notifications. Gated by `profile.isAdmin`. |
| `/how-to` | `pages/how-to.vue` | SSR | Static guide on recording to cassette. |
| `/privacy` | `pages/privacy.vue` | prerender | Privacy policy. Update it whenever a data flow changes. |
| `/editor`, `/cards` | (route rules) | redirect | Legacy URLs → `/mixtape`, `/library?tab=jcards`. |

SSR pages fetch with `useAsyncData` and, on a miss, call `setResponseStatus(404)`
so crawlers see a real 404. All SSR data access goes through the Supabase
**anon** key with RLS deciding what's visible; the server never holds a user session.

---

## 4. Data model

### 4.1 TypeScript types (`app/types/index.ts`)

| Type | Purpose |
| --- | --- |
| `Song` | One track: id, title, artist, album, duration (s), album cover URL, optional `spotifyUri`. |
| `Mixtape` | id, `userId?`, title, `dedicatedTo?`, `cassetteLength` (60/90/120), `sideA`/`sideB: Song[]`, timestamps, `isPublic`, `shareToken?`, `isCopy?`. |
| `JCard` | id, title, `userId`, `mixtapeId?`, `content: JCardContent`, timestamps, `isPublic?`, `isCopy?`, `copiedFromId?`. |
| `JCardContent` | Everything the designer edits: flap count, colours, per-panel HTML, images, inside face, PDF options, custom fonts. Cover and background images also carry a `*ThumbUrl` uploaded alongside the original, used by the Explore grid. Has deprecated fields that `migrateJCardContent()` upgrades on load. |
| `JCardPreviewRow` | A trimmed row from the `public_jcard_previews` view: grid metadata (`flapCount`, `hasInside`) plus a `content` with the inside face, custom fonts and `data:` URLs stripped. Explore listings only — never the full card. |
| `Profile` | id (= auth user id), username, avatarUrl, bio, isPrivate, isAdmin, seenNotificationId, createdAt. |
| `AppNotification` | id, title, body, linkUrl?, linkLabel?, createdAt. |
| `CustomFont` | Uploaded font as base64 + MIME type, stored inside `JCardContent`. |

**IDs:** local drafts use a timestamp-based id from `generateId()`. On first
cloud save a mixtape gets a *deterministic* UUID derived from that local id
(`deterministicUuid()` in `utils/database.ts`) so retries never create
duplicates. J-cards let Postgres mint a UUID. `isCloudId()` tells them apart.

### 4.2 Database tables (Supabase / Postgres)

Full SQL with RLS policies is in `SUPABASE_SETUP.md`. Summary:

| Table | Owner column | Who can read | Notes |
| --- | --- | --- | --- |
| `mixtapes` | `user_id` | owner; anyone if `is_public`; anyone with `share_token` | `is_copy` marks an unedited copy from Explore (can't be made public). |
| `jcards` | `user_id` | owner; anyone if `is_public` | `mixtape_id` links a card to a tape. `is_copy` marks an unedited copy of another public card (can't be made public); `copied_from_id` keeps the credit link. |

Views:

| View | Purpose |
| --- | --- |
| `public_jcard_previews` | `security_invoker` view over `jcards`, filtered to `is_public AND NOT is_copy`. Returns grid metadata plus a `content` trimmed by `jcard_trim_preview_content()`: inside face, custom fonts and inlined `data:` images removed, flap text past the cover dropped. Keeps an Explore page of 12 cards small without a second table. |
| `profiles` | `id` (= `auth.users.id`) | everyone | Created by a trigger on sign-up. Column-level grants stop clients from writing `is_admin`. |
| `notifications` | `created_by` | signed-in users | Insert/delete only when `is_admin()` is true. |
| `feedback` | `user_id` (nullable) | admins (`is_admin()`) | Anyone can insert, rate-limited per user by a SECURITY DEFINER function; admins read/delete from `/admin`. |
| `user_preferences` | `user_id` | owner only | Support-prompt suppression (last shown / clicked / opt-out) and the print-checklist mute. Kept off `profiles` because those are world-readable. Created lazily on first write. |

Storage buckets:

| Bucket | Path convention | Used by |
| --- | --- | --- |
| `jcard-images` | `{userId}/{cardId}/{type}-{ts}.{ext}`, `…-thumb.webp` beside it, `…/inlined-{ts}-{rand}.{ext}` for images lifted out of a copied card | J-card cover/background uploads (`utils/supabaseImages.ts`). Files a card no longer points at are pruned when the designer closes, and a deleted card's files go with it. `scripts/prune-jcard-images.mjs` finds older orphans. |
| `avatars` | `{userId}/avatar-{ts}.jpg` | Profile pictures, resized to 256px client-side (`utils/profileDatabase.ts`) |

SQL functions the client calls or relies on:

| Function | Purpose |
| --- | --- |
| `generate_username(email)` | Email prefix → sanitised unique username; used by the sign-up trigger and backfill. |
| `handle_new_user()` | Trigger on `auth.users` insert → creates the `profiles` row. |
| `is_admin()` | Reads the caller's `profiles.is_admin`; used in notification and feedback policies. |
| `feedback_rate_limit_ok(uid)` | One feedback per user per 10 minutes. |
| `delete_own_account()` | Deletes the caller's `auth.users` row; cascades to profile, mixtapes, jcards. Called via `supabase.rpc()`. |

### 4.3 Browser storage (`utils/localStorage.ts`)

| Key | Contents |
| --- | --- |
| `mixtape-current` | The mixtape being edited (auto-saved on every change). |
| `jcard-active` | The card open in the designer. |
| `jcards` | Locally saved J-cards (also the offline copy of cloud cards). |
| `pending-action` | A copy requested while signed out, replayed after sign-in (`utils/pendingAction.ts`). Expires after 30 minutes, capped at 256KB. |
| `mixtape-pending-save-ids` | local id → cloud id cache for first saves (capped at 200). |
| `mixtape-dirty` | `'1'` while the draft has edits the cloud hasn't seen (drives the leave warning). |
| `mixtape-feedback-last-submit` | Client-side feedback cooldown. |
| `mixtape-notification-dismissed` (session) | Notification closed in this tab. |
| `supportPromptLastShownAt`, `supportPromptOptOut`, `supportPromptClickedAt`, `printChecklistOptOut` | Support-prompt suppression (`utils/supportPrompt.ts`); mirrored to `user_preferences` when signed in. |

---

## 5. Stores (`app/stores/`)

All stores are Pinia setup-stores. They're the only place that holds
cross-page state; pages and components read them directly rather than
prop-drilling.

| Store | Holds | Key actions |
| --- | --- | --- |
| `auth.ts` | Supabase `user`, `session`, `loading` | `init()` wires `onAuthStateChange`; `signUp/signIn/signInWithGoogle/signOut`. |
| `profile.ts` | The signed-in user's `Profile`, `loading`, `isAdmin`, `displayName` | `init()` watches auth and loads (or creates) the profile row; `update(patch)`; `markNotificationSeen(id)`. |
| `mixtape.ts` | The current `mixtape` draft, `activeCard` for the designer, `isSaving` | `updateMixtape(patch)` (tracks whether a copy is still unedited), `save()`, `togglePublic(tape, bool)` (profanity-gated), `enableShare/disableShare`, `openDesigner(card)`. Persists to localStorage via watchers. |
| `jcardLibrary.ts` | Merged list of local + cloud cards, which ids are in the cloud | `loadCards()`, `cardStatus(card)` → local/cloud/synced, `uploadCard`, `deleteCard`, `togglePublic` (profanity-gated). |
| `ui.ts` | Toast, auth-modal open + `authContext` (why it opened), feedback-modal open, the success modal's content | `showToast`, `openAuth(context?)`, `openFeedback`, `openSuccessModal(opts)` (decides whether the coffee block rides along, or falls back to a toast), `hideSupportBlock`, `hideChecklist`. |
| `support.ts` | Support-prompt suppression state (`SupportPromptState`) | `shouldShowSupportBlock()`, `markSupportBlockShown`, `markSupportBlockClicked`, `optOutOfSupportBlock`, `optOutOfPrintChecklist`. Always writes localStorage; when signed in also syncs with `user_preferences` (merge never drops a suppression). |
| `unsaved.ts` | Registry of editor pages holding work not yet in the cloud; the navigation waiting on the user | `register/unregister(key, source)`, `shouldAllow(to, from)` (router guard), `stay`, `approve`, `saveAll`. |

Boot order on the client (`plugins/auth.client.ts`): `auth.init()` then
`profile.init()`, then a watcher on `auth.user` that replays a parked copy
(§9) once. The profile store watches `[auth.loading, auth.user.id]`
and reloads whenever the user changes. `plugins/unsaved.client.ts` installs
the router guard and the `beforeunload` listener for the unsaved store.

---

## 6. Utilities (`app/utils/`)

### Database access (one module per table, all return app-shaped objects)

| Module | Talks to | Highlights |
| --- | --- | --- |
| `supabase.ts` | — | Lazily creates the client from `runtimeConfig.public` (safe under SSR). Exported as a Proxy so call sites just use `supabase.from(...)`. |
| `database.ts` | `mixtapes` | save (idempotent id logic), load own/public/shared, toggle public, share tokens, `searchPublicMixtapes` (paged), `loadPublicMixtapesByUser`. Maps `snake_case` ↔ `camelCase`. |
| `jcardDatabase.ts` | `jcards`, `public_jcard_previews` | CRUD, `upsertJCard` for local→cloud upload, public queries by user / by mixtape, `toggleJCardPublic`, `searchPublicJCards` (paged, reads the view), `copyPublicJCard` (duplicates a public card *and* its images into the caller's library). Public queries exclude `is_copy` rows. |
| `profileDatabase.ts` | `profiles`, `avatars` bucket | Username rules (`USERNAME_RE`, `normalizeUsername`, `usernameError`), `loadOrCreateOwnProfile` (fallback if the trigger didn't run), `loadProfilesByIds` (bylines), `updateProfile`, avatar upload with canvas crop, `deleteOwnAccount`. |
| `notificationDatabase.ts` | `notifications` | `loadLatestNotification`, `listNotifications`, `createNotification`, `deleteNotification`. |
| `feedbackDatabase.ts` | `feedback` | `submitFeedback`, `isRateLimitError`, `listFeedback`, `deleteFeedback` (admin). |
| `supabaseImages.ts` | `jcard-images` bucket | Upload plus a canvas-made WebP thumbnail beside it; delete by public URL; `duplicateJCardImages` re-points a copied card's images at its own folder. Falls back to inlining the file as a `data:` URL when the bucket refuses the write — downscaled first if it's big enough to threaten the localStorage budget (see §13). |
| `supportDatabase.ts` | `user_preferences` | `loadSupportPrefs` (null when no row), `saveSupportPrefs` (upsert). Errors propagate so the store can stay on localStorage. |

### Spotify

| Module | Role |
| --- | --- |
| `spotify.ts` | `searchSpotify(query)` → calls our `/api/spotify/search` proxy and maps results to `Song[]`. |
| `spotifyExport.ts` | Renders the cassette cover(s) and asks `/api/spotify/export` to create the playlist(s); needs a signed-in user. |
| `cassetteCoverImage.ts` | Rasterises the cassette SVG to a small JPEG (string template, no Vue) for the playlist cover. |

### J-card

| Module | Role |
| --- | --- |
| `jcardDefaults.ts` | `buildBlankJCardContent`, `migrateJCardContent` (upgrades old saved shapes), `applyMixtapeToJCard` (pulls track list into panels). |
| `jcardStarterPresets.ts` | Starter presets: complete example cards (fake title, tracklist, styling) loaded from `app/presets/jcards/*.json` at build time. A new card with no tape to build from opens with a random one. The designer's Presets section lists the same files. `cardToStarterPresetFile` serialises the open card for the dev-only "Save as preset" button. |
| `jcardPdf.ts` | Paper size / duplex logic and `exportJCardToPDF`: mounts `JCardPrintable` (+ inside) in a detached `createApp`, snapshots with `html-to-image`, lays pages out with `pdf-lib`. |
| `jcardSanitize.ts` | DOMPurify wrapper for panel HTML before `v-html`. SSR-safe. |
| `htmlUtils.ts` | `liftListColors` — copies span colours onto `<li>` so list markers match. |
| `fontManager.ts` | Curated font list (self-hosted) and `registerCustomFonts` (base64 → `FontFace`). |

### Misc

| Module | Role |
| --- | --- |
| `profanity.ts` | `containsProfanity`, `findProfanity(fields)`, `PROFANITY_MESSAGE`. Used for usernames, bios, and anything being made public. Client-side only. |
| `emailValidation.ts` | `checkSignupEmail` — blocks malformed, reserved, placeholder and throwaway addresses on sign-up and suggests fixes for provider typos (`gmial.com`), so confirmation mails don't bounce. Mirrored server-side by the `before_user_created` hook in `SUPABASE_SETUP.md` Step 4b. |
| `mixtapeTitle.ts` | `DEFAULT_MIXTAPE_TITLE`, `isMixtapeUntitled` (blocks cloud-saving unnamed tapes). |
| `timeUtils.ts` | Duration formatting, side-limit maths, `generateId`. |
| `localStorage.ts` | The keys listed in §4.3. `saveJCardToLocal` returns `false` on a refused write so callers don't report a card as saved when it landed nowhere. |
| `pendingAction.ts` | Parks one "copy this once I'm signed in" request in localStorage with a 30-minute expiry. J-cards park an id; mixtapes park the whole tape (see §9). |
| `supportPrompt.ts` | `SUPPORT_URL`, the coffee-block rules (`evaluateSupportBlock`: opt-out → 180-day donor cooldown → 30-day show cooldown), `mergeSupportState`, and the localStorage read/write for §4.3's support keys. |
| `mixtapeStats.ts` | `mixtapeFacts(mixtape)` — runtime per side vs. capacity, distinct artists; the "facts, not praise" lines in success modals. |
| `analytics.ts` | `trackEvent(name, props)` wrapper over Vercel Analytics `track()`; events: `support_block_shown/clicked/opted_out` (with `trigger`), `print_checklist_opted_out`. |

---

## 7. Components by feature

### Navigation & chrome
- `ui/NavBar.vue` — logo, breadcrumb slot, right-hand buttons (Admin, Guide, Explore, Library, Sign In *or* profile avatar button). Collapses into a hamburger panel under 900px; the panel repeats the breadcrumb slot.
- `home/HomeFooter.vue` — brand, privacy link, Feedback / Contact / Buy-me-a-coffee (tracked as `support_block_clicked` with `trigger: 'footer'`). Used on every page.
- `ui/Toast.vue`, `auth/AuthModal.vue`, `feedback/FeedbackModal.vue` — mounted once in `layouts/default.vue`, driven by the `ui` store.
- `ui/SuccessModal.vue` — the post-action confirmation (Spotify playlist link, share link, PDF print checklist) with the rate-limited "Buy me a coffee" footer. Opened via `ui.openSuccessModal()`; closing (×/Escape) never opts out, only the "Don't show this again" links do.
- `ui/UnsavedChangesModal.vue` — hazard-striped warning shown when leaving an editor with unsaved work (Stay / Save & leave / Leave without saving). Mounted in the layout, driven by the `unsaved` store.
- `notifications/NotificationModal.vue` — mounted on the homepage only. Shows the newest notification if its id ≠ `profile.seenNotificationId` and it wasn't closed in this tab.

### Mixtape editor (`/mixtape`)
- `ui/SearchBar.vue` + `ui/SearchResult.vue` — debounced Spotify search, "add to A/B" with on-tape indicators.
- `tape/TapeSide.vue` — one side's track list with drag-and-drop reorder, remove, move-to-other-side, remaining-time bar.
- `tape/TapePreview.vue` — cassette art, title/dedication, length picker, save / new / public / share / export actions.
- `tape/CassetteSVG.vue` — the animated cassette graphic (also reused on detail pages).
- `spotify/ExportToSpotify.vue` — connect + export button with state machine.
- `ui/Floaters.vue` / `FloaterShape.vue` — decorative background shapes that change with the active side.

### Explore / sharing
- `mixtape/MixtapeDetailView.vue` — read-only tape page used by `/explore/:id` and `/share/:token`: cassette, Spotify export, `tape/ReadOnlySide` lists, "Copy to my library", author byline, linked public J-cards.
- `ui/AuthorByline.vue` — "by @username" with avatar. Rendered as a `<span role="link">` so it can sit inside a card that is itself a link.
- `ExplorePagination.vue` — wraps `UPagination` with the site's button styling; `show-edges` keeps first/last visible.
- `explore/ExploreMixtapes.vue` / `explore/ExploreJCards.vue` — one per tab, same shape: search window, result count, pagination, skeleton / error / empty states, page 1 rendered on the server.
- `jcard/JCardExplorePreview.vue` — the grid thumbnail: the real `Spine` + `CoverFlap` parts at natural mm size under one `transform: scale()`, so line breaks match the full-size card instead of being re-flowed. The scale is measured **once per grid** by the tab component and handed down as `--jc-scale`; the preview owns no observer of its own. Custom fonts are deliberately not registered here — `registerCustomFonts` writes to the global `document.fonts`, so same-named fonts from different cards would collide across the grid.

### J-card designer (`/cards/designer`)
- `jcard/JCardView.vue` — owns the card being edited: undo/redo history, debounced autosave (local first, cloud if signed in), public toggle guard. Renders previews + settings.
- `jcard/JCardSettings.vue` + `SettingsBlock.vue` + `settingsSections.ts` — the collapsible right-hand panel (info, presets, layout, fonts, flaps, background, spine, back, inside, mixtape link, export).
- `jcard/ContentEditor.vue` — Tiptap editor with custom extensions for per-panel HTML.
- `jcard/ImageUpload.vue`, `MixtapeLinkPicker.vue` — helpers used inside settings.
- `jcard/JCardPreview.vue` / `JCardInsidePreview.vue` — scaled live previews (client-only: they use `document.fonts` and ResizeObserver).
- `jcard/JCardPrintable.vue` / `JCardInsidePrintable.vue` — 1:1 mm-accurate versions used only by the PDF exporter; import their parts explicitly because they render outside Nuxt.
- `jcard/parts/*` — `CoverFlap`, `ContentFlap`, `Spine`, `BackPanel`, `InsidePanel`, `InsideBackPanel`; `dimensions.ts` holds the mm widths, `inside.ts` resolves inside-face settings shared by preview and printable.
- `jcard/JCardReadOnly.vue` — both previews wrapped in `<ClientOnly>` plus custom-font registration; used on public pages.
- `jcard/JCardLibrary.vue` — the card grid in `/library` with local/cloud/synced badges, upload, public toggle, delete.

### Landing page
- `home/HeroSection`, `TapeStrip`, `FeatureBar`, `MixtapeSection`, `JCardSection`, `HowItWorksSection`, `CtaSection` (shows recent tapes when signed in), plus the `*Mock` components that draw fake UI for illustration.

---

## 8. Styling

- **Global entry:** `app/assets/css/index.css` imports, in order: Tailwind + Nuxt UI, `fonts.css`, `App.css` (design tokens: colours, shadows, spacing, `--font-display` VT323 / `--font-body`), then one file per feature.
- **Conventions:** plain CSS with BEM-ish prefixes per area — `lp-` (landing/nav), `lib-` (library/explore pages), `gd-` (guide/privacy), `pf-` (profiles), `adm-` (admin), `notif-` (notification modal), `jcard-`/`jcl-` (designer/library), `explore-pager-`.
- **Shared page shells:** `.lib-page` + `.lib-header` + `.lib-section` is the standard "app page" frame (library, explore, profile, admin, detail pages). `.gd-page` is the long-form article frame (how-to, privacy).
- **Buttons:** `.lp-btn` with colour modifiers (`-paper`, `-mustard`, `-plum`, `-forest`, `-seafoam`); `.btn` is the smaller in-panel button.
- **Breakpoints:** 900px (nav collapses, feature bar goes 2-col), 768px (section heads stack), 600px (single column, stacked footer buttons).
- Tailwind is loaded (Nuxt UI needs it) but the codebase barely uses it; the few utility classes in use (`transform-origin-top-left`, `transition-opacity`, `footer-btn`…) are hand-written in `utilities.css`. Keep styling in the feature CSS files rather than sprinkling Tailwind classes into templates.

---

## 9. Key flows

**Sign-in → profile.** `AuthModal` calls the auth store. Supabase fires
`onAuthStateChange` → `auth.user` set → profile store loads
`profiles` row (creating one if the DB trigger didn't) → NavBar shows the
avatar button, `NotificationModal` checks for something new.

**Saving a mixtape.** Editor edits go through `store.updateMixtape()` and are
mirrored to localStorage instantly. "Save to Cloud" → `store.save()` checks
signed-in, named, and (if already public) profanity-clean → `saveMixtape()`
upserts with the deterministic UUID → store now holds the cloud copy.

**Making something public.** `togglePublic` in the mixtape or J-card store
runs `findProfanity()` over the user-written text first and refuses with a
toast. The library's optimistic toggle rolls back on `false`.

**Explore.** SSR fetches page 1 with `searchPublicMixtapes` (RLS only returns
`is_public` rows that aren't copies) then batch-loads authors with
`loadProfilesByIds`. Client-side search/paging repeats the same two calls.
The J-Cards tab is the same shape against `searchPublicJCards`, which reads
the trimmed `public_jcard_previews` view rather than `jcards`.

**Copy to my library (auth-gated).** Both kinds of copy go through
`useCopyToLibrary`. Signed in, the copy runs immediately. Signed out, the
request is parked in localStorage and `AuthModal` opens with a line saying
why; `plugins/auth.client.ts` replays it as soon as a session appears and
drops the user in the matching editor.

Parking it is what carries the request across Google's OAuth leg, which is a
*full-page redirect back to the site root* — not to the page the button was
on — so nothing in memory or in the URL survives. It covers the email
confirm flow for the same reason.

Two details worth keeping:
- The plugin **watches `auth.user`** instead of subscribing to
  `onAuthStateChange`. `getSession()` and the `INITIAL_SESSION` event both
  deliver the same session (a raw subscription fires twice), and supabase-js
  holds its auth lock across that callback, where awaiting further Supabase
  calls can deadlock. A watcher runs outside the lock, guarded to replay once.
- The parked action is **cleared before it runs**, so a failure can't re-fire
  on every reload. The cost is that a failed resume is gone; the error toast
  says to open the card and try again.

What each kind parks differs on purpose. A J-card parks only its id — the
copy re-reads the card anyway, and card content can be megabytes of inlined
images. A mixtape parks the whole tape: copying one is purely client-side
with nothing to re-read, and `MixtapeDetailView` also serves `/share/:token`,
whose tapes aren't public and so couldn't be re-read by id.

**Copying a mixtape.** Clones the tape with a new local id and
`isCopy: true` and loads it into the editor (nothing is written to the cloud
until the user saves). The store keeps a content signature; until the content
differs, "Make Public" stays disabled.

**Copying a J-card.** Unlike a mixtape this *is* a cloud write, because the
images have to be dealt with. `copyPublicJCard` mints the new card's UUID
first so images can be filed under the card that owns them, duplicates every
image in the content into `{myUserId}/{newCardId}/` — server-side copy, else
fetch and re-upload, else keep the original URL — then inserts a private,
mixtape-unlinked row with `is_copy` and `copied_from_id` set. Duplicating
rather than sharing the URLs means the copy survives the original author
replacing or deleting their images. Images the source carried inline are
uploaded rather than copied across, so a copy never inherits a `data:` URL.
`JCardView` then tracks a content signature exactly like the mixtape store:
editing clears `is_copy` (which rides along on every save), undoing back to
the original restores it, and an unedited copy can't be made public from
either the designer or the library.

**J-card autosave.** `JCardView.update()` pushes history, saves to
localStorage, and schedules `doSave()` 1.2s later; if signed in it creates or
updates the cloud row and adopts the returned id.

Two invariants hold this together, and breaking either loses work silently:

- **The working card is mirrored into `mixtape.activeCard` on every change.**
  The store is what persists `jcard-active`, and what seeds `JCardView` when
  it mounts, so a card that only ever lives in the component's own ref is
  gone on reload or browser-back — while the library, which reads the
  separate `jcards` key that autosave *does* write, still shows it.
- **Only a UUID id means "the cloud has this row".** `jcards.id` is a `uuid`
  column and local drafts carry a timestamp id from `generateId()`, so
  querying with one is an error, not a miss. `doSave` branches on
  `isCloudId()`: update a known row, check-then-write an unconfirmed UUID, or
  let Postgres mint an id for a local draft and adopt it (dropping the
  local-id entry so the library doesn't list the card twice).

**Starter presets.** A brand-new card (`JCardView.makeBlank`) is built from
the current tape when that tape has tracks or a real name, as before.
Otherwise it opens with a random starter preset. Presets are plain JSON in
`app/presets/jcards/`, bundled by `import.meta.glob`, so there is no table
and no backend involved; their images sit in `public/presets/jcards/<id>/`.
Under `nuxt dev` the designer shows **★ Save as preset**, which posts the open
card to `server/api/dev/jcard-presets.post.ts`. That route writes the JSON and
copies uploaded or inlined images into the public folder; it is a 404 in
production builds. The Presets section also gets a dev-only ✕ per preset,
backed by `jcard-presets.delete.ts`, which removes the JSON and its image
folder. Commit both folders to ship a preset (or a deletion).

**PDF export.** `exportJCardToPDF()` mounts the printable components in a
hidden `createApp`, waits for fonts/images, `toPng()`s each face, and places
them on A4/Letter/fit pages via `pdf-lib`, mirroring page 2 for duplex.

**Spotify export.** Visitors never sign in to Spotify. `exportMixtapeToSpotify()`
renders the cassette JPEG in the browser and posts the track URIs to
`server/api/spotify/export.post.ts` with the Supabase access token. The server
checks the user, rate limits (per IP, per user per day, site-wide per day),
and creates a public playlist on the site's own Spotify account
(`server/utils/spotifySite.ts`, refresh token in `SPOTIFY_SITE_REFRESH_TOKEN`).
Visitors open the link and save it, or copy its tracks into their own
playlist. Spotify caps an account at roughly 10,000 playlists; the server
logs a warning at 9,000, and switching to a fresh account is an env change.
An exact duplicate (same playlist name, same tracks in order) reuses the
earlier playlist: the server hashes it and looks it up in `spotify_exports`
(SUPABASE_SETUP.md step 3k) through two RPCs, then checks on Spotify that the
playlist still exists on the site account under that name. The export button
stays in its loading state for at least 3.5 s, because Spotify can take a few
seconds to show a new playlist's tracks.

**Support prompt.** Passive placements (footer button, library card, the
"Made with" line in the PDF margin, the Spotify playlist description) are
always on. The active ask only rides inside `SuccessModal`, which fires
*after* a Spotify export, a share-link copy / "Make Public", or a PDF
download. `ui.openSuccessModal()` asks the `support` store whether the coffee
block may show (opt-out → 180 days after a click → 30 days after a show),
marks it shown, and fires `support_block_shown`; if neither the modal's own
content (link, checklist, facts) nor the block should appear, it shows the
caller's fallback toast instead. Preferences live in localStorage and, when
signed in, `user_preferences` (merged on sign-in so no suppression is lost).

**Notifications.** Admin posts via `/admin` (RLS checks `is_admin()`). On the
homepage the modal fetches the single newest row; "Close" writes a
sessionStorage flag, "Don't show again" writes `seen_notification_id` on the
profile. A newer notification has a new id, so it shows again automatically.

**Unsaved-changes guard.** The mixtape editor and the J-card designer
register an `UnsavedSource` (route path, a `dirty()` probe, a `save()`)
with the `unsaved` store while mounted. The mixtape store keeps a `dirty`
flag (set on every edit, cleared by a cloud save, persisted in localStorage);
`JCardView` keeps `cloudDirty` (set on edit/undo/redo, cleared when the
autosave's cloud write confirms). On any route change away from an editor's
path the router guard blocks, the styled modal asks, and "Save & leave"
runs the sources' `save()` before retrying the navigation with a one-shot
bypass. Tab close / reload use the browser's native `beforeunload` prompt,
which can't be styled and only appears after the user has interacted with
the page.

**Account deletion.** `/profile` → type username to confirm →
`deleteOwnAccount()` removes the user's files from both buckets through the
storage API (while their policies still apply), calls `rpc('delete_own_account')`,
then signs out.

---

## 10. Server (`server/`)

- `api/spotify/search.get.ts` — `GET /api/spotify/search?q=…`. Fetches a
  client-credentials token with `SPOTIFY_CLIENT_ID/SECRET` from `process.env`,
  caches it in memory, searches tracks, returns raw Spotify JSON. Throttled by
  `utils/rateLimit.ts` per client IP (fixed window, in-memory, resets on cold
  start — good enough to blunt scripted abuse, not a hard guarantee).

Everything else (auth, DB, storage) is Supabase-direct from the browser or
from SSR with the anon key. There is no service-role key anywhere in the app.

---

## 11. Configuration & environment

`nuxt.config.ts` holds: modules, component auto-import rule, `routeRules`
(render mode per path, legacy redirects), `runtimeConfig.public` (the
`NUXT_PUBLIC_*` variables), global `<head>` (meta, OG tags, JSON-LD, favicons),
and `typescript.typeCheck: false`.

Environment variables (see `.env.example`):

| Variable | Where used |
| --- | --- |
| `NUXT_PUBLIC_SUPABASE_URL`, `NUXT_PUBLIC_SUPABASE_ANON_KEY` | `utils/supabase.ts` |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | server only, `server/api/spotify/search.get.ts` and `server/utils/spotifySite.ts` |
| `SPOTIFY_SITE_REFRESH_TOKEN` | server only, `server/utils/spotifySite.ts` (site account that owns exported playlists) |
| `NUXT_PUBLIC_SPOTIFY_EXPORT_ENABLED` | shows the export button and enables `/api/spotify/export` |
| `NUXT_PUBLIC_TURNSTILE_SITE_KEY` | `auth/TurnstileWidget.vue`; the secret goes into Supabase's dashboard, not the app |

---

## 12. Adding things — checklists

**A new page**
1. Create `app/pages/<name>.vue`; use `<NavBar>` + `.lib-page` or `.gd-page` shell + `<HomeFooter>`.
2. Add a `routeRules` entry in `nuxt.config.ts` (`ssr: false` if it touches browser-only APIs or needs auth).
3. Call `useSeoMeta()`; add to `public/sitemap.xml` if it's public.

**A new table or column**
1. Write the SQL (table, indexes, RLS, grants) as a new "Step 3x" in `SUPABASE_SETUP.md`, plus a migration snippet for existing databases.
2. Add/extend the type in `app/types/index.ts` and the `Db*` interface + mapper in the matching `utils/*Database.ts`.
3. If it's user-visible data, update `/privacy`.

**A new third-party service**
1. Add its env var to `.env.example` and `runtimeConfig` if public.
2. Add it to the providers list in `pages/privacy.vue`.

**A new J-card content field**
1. Add to `JCardContent`, give it a default in `buildBlankJCardContent()` and a migration in `migrateJCardContent()` if older saves need it.
2. Render it in the relevant `parts/*` component (which feeds both preview and printable).
3. Add the control to `JCardSettings.vue`.

---

## 13. Things to know before changing stuff

- **RLS is the security boundary.** The anon key is public; every read/write the client can do is exactly what the policies allow. Never rely on client-side checks alone for anything sensitive (the profanity filter is deliberately client-only and only guards taste, not security).
- **`profiles.is_admin` cannot be set from the client** thanks to column-level grants. Set it in the SQL editor.
- **Deterministic mixtape ids** mean the same local draft always maps to the same cloud row; don't replace this with `crypto.randomUUID()` or retries will duplicate tapes.
- **Printable vs preview** J-card components must stay visually identical; they share the `parts/` components and `inside.ts` for that reason.
- **SSR pages can't use** `localStorage`, `document`, `window`, or the auth session. Wrap browser-only components in `<ClientOnly>` (see `JCardReadOnly.vue`).
- **Signed-out image uploads fall back to inlining.** `ImageUpload` passes `auth.user?.id ?? 'local'`, and the bucket's owner-folder policy refuses a write to `local/…`, so every image a signed-out visitor adds ends up as a `data:` URL inside the card. Those are capped to 1200px / ~600KB before inlining, because a full-resolution photo base64s past the whole localStorage budget and takes the card with it. Don't remove the cap without giving signed-out uploads somewhere real to go.
- **Never put `opacity` on a container that holds a button.** It composites the element and its descendants as one group, so the CTA fades with the text and no child rule can win the contrast back (this is why `.lib-empty` and `.jcard-library-empty` mute their `<p>`s instead of themselves).
- **Fonts are bundled**, not fetched. Adding a font means adding a Fontsource package and an `@import` in `fonts.css`, then listing it in `fontManager.ts` if the designer should offer it.
- **`DEPLOYMENT.md` still references a `nuxt/` subfolder** from the React→Nuxt migration; the app now lives at the repo root, so read it with that in mind.
