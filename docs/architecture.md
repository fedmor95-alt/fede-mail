# Architecture

Velo follows a **three-layer architecture** with clear separation of concerns.

```
+--------------------------+
|     React 19 + Zustand   |   UI Layer
|  Components + 13 Stores  |   (TypeScript)
+--------------------------+
|     Service Layer         |   Business Logic
|  Email Provider / Gmail / |   (TypeScript)
|  IMAP / DB / AI / Sync /  |
|  Calendar / Bundles /     |
|  Filters / Notifications  |
+--------------------------+
|     Tauri v2 + Rust       |   Native Layer
|  System Tray / OAuth /    |   (Rust)
|  SQLite / Notifications / |
|  Deep Links / Autostart   |
+--------------------------+
```

## Tech Stack

| Layer | Technology |
|-------|-----------|
| **Framework** | [Tauri v2](https://v2.tauri.app/) |
| **Frontend** | React 19, TypeScript, Zustand 5 |
| **Styling** | Tailwind CSS v4 |
| **Editor** | TipTap v3 |
| **Backend** | Rust |
| **Database** | SQLite (via tauri-plugin-sql) |
| **Search** | FTS5 with trigram tokenizer |
| **AI** | AI accounts chosen by the user: Anthropic Claude, OpenAI, Google Gemini (API key), Ollama and OpenAI-compatible local servers, ChatGPT plan (sign-in), Claude plan (through the installed Claude Code). Requests go down a fallback line of account + model |
| **Icons** | Lucide React |
| **Drag & Drop** | @dnd-kit |
| **Testing** | Vitest + Testing Library |

## Data Flow

1. **Sync** -- Background sync every 60s. Gmail accounts use Gmail History API (delta sync, falls back to full sync if history expires ~30 days). IMAP accounts use UIDVALIDITY/last_uid tracking for efficient delta sync.
2. **Storage** -- All messages, threads, labels, contacts, calendar events, and AI results stored in local SQLite (38 tables) with FTS5 full-text indexing.
3. **State** -- Thirteen Zustand stores manage UI state. No middleware, no persistence needed -- ephemeral state rebuilds from SQLite on startup.
4. **Rendering** -- Email HTML is sanitized with DOMPurify and rendered in sandboxed iframes. Remote images blocked by default.
5. **Background services** -- Seven interval checkers run continuously: sync (60s), snooze (60s), scheduled send (60s), follow-up reminders (60s), newsletter bundles (60s), offline queue processor (30s), and attachment pre-cache (15min).
6. **Security** -- Phishing link detection scores message links with 10 heuristic rules. SPF/DKIM/DMARC authentication headers parsed and displayed as badges.

## Project Structure

```
velo/
├── src/
│   ├── components/           # React components (14 groups, ~140 files)
│   │   ├── layout/           # Sidebar, EmailList, ReadingPane, TitleBar
│   │   ├── email/            # ThreadView, MessageItem, EmailRenderer,
│   │   │                     # ContactSidebar, SmartReplySuggestions,
│   │   │                     # InlineReply, ThreadSummary, FollowUpDialog,
│   │   │                     # AuthBadge, AuthWarningBanner, PhishingBanner,
│   │   │                     # LinkConfirmDialog, CategoryTabs, TranslationBanner,
│   │   │                     # PrioritySection, ThreadSidePanels
│   │   ├── composer/         # Composer, AddressInput, EditorToolbar,
│   │   │                     # ScheduleSendDialog, FromSelector,
│   │   │                     # ai/ (writing with AI inside the editor)
│   │   ├── assistant/        # AssistantPanel, reply handoff to the composer
│   │   ├── search/           # CommandPalette, SearchBar, ShortcutsHelp, AskInbox
│   │   ├── settings/         # SettingsPage, FilterEditor, LabelEditor,
│   │   │                     # SubscriptionManager, ContactEditor,
│   │   │                     # QuickStepEditor, SmartFolderEditor,
│   │   │                     # ai/ (AI accounts, fallback lines, feature switches)
│   │   ├── accounts/         # AddAccount, AddImapAccount, AccountSwitcher, SetupClientId
│   │   ├── calendar/         # CalendarPage, MonthView, WeekView, DayView,
│   │   │                     # EventCard, EventCreateModal
│   │   ├── attachments/      # AttachmentLibrary, AttachmentGridItem, AttachmentListItem
│   │   ├── tasks/            # TasksPage, TaskItem, TaskSidebar, TaskQuickAdd,
│   │   │                     # AiTaskExtractDialog
│   │   ├── help/             # HelpPage, HelpSidebar, HelpSearchBar,
│   │   │                     # HelpCard, HelpCardGrid, HelpTooltip
│   │   ├── labels/           # LabelForm
│   │   ├── dnd/              # DndProvider (drag threads → sidebar labels)
│   │   └── ui/               # EmptyState, Skeleton, ContextMenu, OfflineBanner, AiMark,
│   │                         # AiFallbackNotice, illustrations/
│   ├── services/             # Business logic layer
│   │   ├── db/               # SQLite queries (35 files), migrations, FTS5
│   │   ├── email/            # EmailProvider abstraction, providerFactory,
│   │   │                     # gmailProvider, imapSmtpProvider
│   │   ├── gmail/            # GmailClient, tokenManager, syncManager
│   │   ├── imap/             # IMAP sync, folder mapper, auto-discovery,
│   │   │                     # config builder, Tauri command wrappers
│   │   ├── threading/        # JWZ threading engine for IMAP conversations
│   │   ├── ai/               # Router with fallback lines, AI accounts and providers,
│   │   │                     # feature switches, summaries, translation, assistant,
│   │   │                     # writing in the editor, triage, Ask Inbox, auto-drafts
│   │   ├── google/           # Google Calendar API
│   │   ├── composer/         # Draft auto-save
│   │   ├── search/           # Query parser, SQL builder, sentence-to-query (AI)
│   │   ├── filters/          # Auto-apply filter engine
│   │   ├── categorization/   # Rule-based categorization engine
│   │   ├── snooze/           # Snooze & scheduled send checkers
│   │   ├── followup/         # Follow-up reminder checker
│   │   ├── bundles/          # Newsletter bundle manager
│   │   ├── notifications/    # OS notification manager
│   │   ├── contacts/         # Gravatar integration
│   │   ├── attachments/      # Attachment cache manager, pre-cache manager
│   │   ├── unsubscribe/      # One-click unsubscribe (RFC 8058)
│   │   ├── quickSteps/       # Quick step executor, types, defaults
│   │   ├── queue/            # Offline queue processor
│   │   ├── tasks/            # Task recurrence manager
│   │   ├── emailActions.ts   # Centralized email action service (offline-aware)
│   │   ├── badgeManager.ts   # Taskbar badge count
│   │   ├── deepLinkHandler.ts # mailto: protocol handler
│   │   └── globalShortcut.ts # System-wide compose shortcut
│   ├── stores/               # Zustand stores (13): ui, account, thread,
│   │                         # composer, label, contextMenu, shortcut, smartFolder, task,
│   │                         # aiStatus, assistant, translation, triage
│   ├── hooks/                # useKeyboardShortcuts, useClickOutside, useContextMenu,
│   │                         # useAiFeature, useMessageTranslation, useListSummaries
│   ├── utils/                # crypto, date, emailBuilder, sanitize, imageBlocker,
│   │                         # mailtoParser, fileUtils, templateVariables, noReply
│   ├── constants/            # Keyboard shortcuts, color themes, help content
│   └── styles/               # Tailwind CSS v4 globals
├── src-tauri/
│   ├── src/                  # Rust backend (tray, OAuth, splash, single-instance,
│   │   │                     # IMAP client, SMTP client, Tauri commands)
│   ├── capabilities/         # Tauri v2 permissions
│   └── icons/                # App icons (all platforms)
├── docs/                     # Documentation
├── package.json
├── CLAUDE.md                 # AI coding assistant context
└── README.md
```

## Rust Backend

The Rust layer (`src-tauri/src/`) handles system integration and performance-critical email protocol operations. It provides:

- **System tray** -- Show/hide, check mail, quit menu
- **OAuth server** -- Localhost PKCE server on port 17248; a loopback listener and form posts for the ChatGPT sign-in of the AI accounts
- **Claude Code** (`claude_code.rs`) -- Runs the user's installed Claude Code, unmodified and with no tools, for AI accounts on the Claude plan
- **IMAP client** (`imap/`) -- Full IMAP protocol via `async-imap` + `mail-parser`. Supports TLS/STARTTLS/plain, XOAuth2 auth. Operations: FETCH, STORE, MOVE, DELETE, APPEND, LIST, STATUS
- **SMTP client** (`smtp/`) -- Email sending via `lettre`. Supports TLS/STARTTLS/plain. Parses RFC 2822 envelopes
- **Splash screen** -- Shown during initialization, closed when ready
- **Single instance** -- Prevents duplicate app windows, forwards deep link args
- **Close** -- Closing the main window quits the app (macOS: hides it; the Dock icon brings it back)
- **Custom titlebar** -- Overlay on macOS, frameless on Windows/Linux
- **Windows AUMID** -- Set for proper notification identity

**Tauri commands:** `start_oauth_server`, `close_splashscreen`, `set_tray_tooltip`, `open_devtools`, 11 IMAP commands (`imap_test_connection`, `imap_list_folders`, `imap_fetch_messages`, etc.), 2 SMTP commands (`smtp_send_email`, `smtp_test_connection`), OAuth helpers used by the ChatGPT sign-in (`oauth_listen`, `oauth_wait`, `oauth_cancel`, `oauth_post_form`). AI models are called from the webview: there are no AI-specific commands

**Plugins (13):** sql, notification, opener, log, dialog, fs, http, single-instance, autostart, deep-link, global-shortcut

**Rust dependencies (IMAP/SMTP):** `async-imap`, `tokio-native-tls`, `mail-parser`, `lettre`

## Service Layer

All business logic lives in `src/services/` as plain async functions (except `GmailClient` class). Email operations use the `EmailProvider` abstraction — all sync/send flows go through `providerFactory.ts` which returns the appropriate provider (Gmail API or IMAP/SMTP) based on the account type.

| Service | Description |
|---------|-------------|
| `db/` | SQLite queries (35 files), migrations, FTS5 search |
| `email/` | EmailProvider abstraction, provider factory, Gmail/IMAP adapters |
| `gmail/` | Gmail client, token management, sync engine |
| `imap/` | IMAP sync, folder-to-label mapping, auto-discovery, Tauri command wrappers |
| `threading/` | JWZ threading algorithm for IMAP message grouping |
| `ai/` | `router.ts` (`runAi`/`runAiJson`) sends every request down a fallback line of AI account + model: one line for what the user asks, one for automatic jobs with a daily cap. `featureSwitches.ts` holds one switch per feature plus the master switch, checked again before every step. Features: thread summary, translation, assistant panel, writing in the editor, list summaries and priority (triage), smart replies, Ask Inbox, categorization, smart labels, writing style and auto-drafts, task extraction. Results are kept per thread in `ai_results` |
| `google/` | Google Calendar API |
| `composer/` | Draft auto-save (3s debounce) |
| `search/` | Gmail-style query parser, SQL builder, `naturalQuery.ts` (a sentence turned into operators by a model) |
| `filters/` | Auto-apply filter engine (AND logic) |
| `categorization/` | Rule-based categorization before AI fallback |
| `snooze/` | Snooze & scheduled send background checkers |
| `followup/` | Follow-up reminder checker |
| `bundles/` | Newsletter bundling with delivery schedules |
| `notifications/` | OS notifications with VIP filtering |
| `contacts/` | Gravatar integration |
| `attachments/` | Local attachment caching, pre-cache recent attachments |
| `unsubscribe/` | One-click unsubscribe (RFC 8058) |
| `quickSteps/` | Custom action chains with executor engine |
| `queue/` | Offline queue processor with exponential backoff |
| `tasks/` | Task recurrence manager |
| `smartLabels/` | AI-powered auto-labeling with two-phase matching (criteria + AI) |

**Root-level services:** `emailActions.ts` (centralized offline-aware email actions), `badgeManager.ts` (taskbar badge), `deepLinkHandler.ts` (mailto: protocol), `globalShortcut.ts` (system-wide compose)

## UI Layer

Thirteen Zustand stores manage ephemeral UI state:

| Store | Purpose |
|-------|---------|
| `uiStore` | Theme, sidebar, sidebar nav config, reading pane, density, font scale, selections, online status, pending ops count |
| `accountStore` | Account list, active account |
| `threadStore` | Thread list, selected thread, loading state |
| `composerStore` | Compose state, recipients, body, attachments |
| `labelStore` | Label list, label operations |
| `contextMenuStore` | Right-click context menu state |
| `shortcutStore` | Custom keyboard shortcut bindings |
| `smartFolderStore` | Saved searches with dynamic query tokens |
| `taskStore` | Task list, filters, grouping, thread tasks, incomplete count |
| `aiStatusStore` | Which account and model answered last, fallback notice |
| `assistantStore` | Assistant chats, one per conversation (in memory only) |
| `translationStore` | Translation state per message |
| `triageStore` | One-line list summaries and the "Prioritarie" section |

## Database

SQLite via Tauri SQL plugin. 30 migrations, 38 tables total. AI: `ai_accounts` (accounts, encrypted secret) and `ai_results` (output per thread, valid while the thread's fingerprint matches).

Key tables: `accounts` (with `provider`, IMAP/SMTP fields), `messages` (with FTS5 index, `auth_results`, IMAP headers, `imap_uid`, `imap_folder`), `threads` (with `is_pinned`, `is_muted`), `thread_labels`, `labels` (with `imap_folder_path`, `imap_special_use`), `contacts`, `attachments` (with `imap_part_id`), `filter_rules`, `scheduled_emails`, `templates`, `signatures`, `image_allowlist`, `settings`, `ai_cache`, `thread_categories`, `calendar_events`, `follow_up_reminders`, `notification_vips`, `unsubscribe_actions`, `bundle_rules`, `bundled_threads`, `send_as_aliases`, `smart_folders`, `link_scan_results`, `phishing_allowlist`, `quick_steps`, `folder_sync_state` (IMAP sync tracking), `pending_operations` (offline action queue), `local_drafts` (offline draft persistence), `writing_style_profiles` (AI writing style per account), `tasks` (full task management with priorities, subtasks, recurrence), `task_tags` (custom task tag colors), `smart_label_rules` (AI-powered auto-labeling rules).

## Startup Sequence

1. Run database migrations, then move old single-provider AI settings to AI accounts (once)
2. Restore persisted settings (theme, sidebar, density, font scale, reading pane, etc.)
3. Load custom keyboard shortcuts
4. Initialize email providers for all accounts (Gmail API clients + IMAP providers), sync send-as aliases for Gmail accounts
5. Start background sync (60s interval), backfill uncategorized threads
6. Start background checkers (snooze, scheduled send, follow-up, bundles, queue processor, attachment pre-cache, AI triage scheduler)
7. Initialize network status detection (online/offline listeners)
8. Initialize OS notifications
9. Register global compose shortcut
10. Initialize deep link handler (`mailto:`)
11. Update taskbar badge count
12. Close splash screen, show main window

## Packaging & Distribution

Velo supports standard Linux distribution formats via automated and local build processes:

- **RPM & COPR**: Native RPM generation is integrated via Tauri's bundler (`tauri build -b rpm`), making it trivial to build and test RPMs locally or publish SRPMs to Fedora COPR.
- **Flatpak**: A Flatpak manifest (`com.velomail.app.yml`) defines the sandbox environment, leveraging the GNOME 46 runtime and Rust/Node.js SDK extensions. Local builds are streamlined via an npm script (`npm run flatpak`) which uses `flatpak-builder` while excluding host-specific artifacts to ensure reproducible sandboxed builds.
